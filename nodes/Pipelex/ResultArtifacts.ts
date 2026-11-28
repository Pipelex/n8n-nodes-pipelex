/**
 * Result artifacts handed back by reference — fetching what the results route did not put inline.
 *
 * The API Gateway in front of the hosted API refuses to deliver a body past its 10 MB limit, so
 * `GET /v1/runs/{pipeline_run_id}/results` measures the artifacts it is about to send and, when
 * together they would take the body past its inline budget (just under that limit), hands the
 * largest back by reference: such an artifact's own field reads `null` and `artifact_links` maps
 * its name, as `?artifacts=` names it, to `{ url, expires_at }`, a GET of its stored file signed
 * for fifteen minutes. For `tokens_usages` the stored file is the envelope
 * `{ tokens_usages, usage_assembly_error }`, so both fields are `null` in the body and both are
 * filled from the file. `artifact_links` is absent when everything fits, and a `null` field with
 * no link still means the run did not write the file (`RunResultsResponse` in pipelex-server's
 * `platform/src/pipelex_platform/routers/v1/runs.py`).
 *
 * The node fills every artifact it asked for ({@link RESULT_ARTIFACTS}) from its link before it
 * reads the result in any other way: the completed-run check on `main_stuff`, the stored texts'
 * concepts read from `working_memory` and `output_form`, and the mid-write wait all see the
 * artifacts as they would have arrived inline. An artifact that cannot be fetched fails the item
 * saying it was handed back by reference, never the mid-write wait, which would read the same
 * `null` again and again.
 *
 * How the files are read, as the stored texts' links are (`StorageReads.ts`): a plain GET with no
 * `Authorization` (the signature in the link is the credential, and storage refuses a second
 * one), no redirect followed, the body read as a stream and capped, under a deadline of the
 * node's own linked with the execution's cancel signal. The artifacts are read together, and the
 * first that fails stops the others. A link names nothing of the item, and is never written into
 * an item, an error or a log: it is a bearer capability. The `artifact_links` map itself is
 * dropped from the item for the same reason, once its artifacts are in place.
 */

import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type IHttpRequestMethods,
	type IN8nHttpFullResponse,
} from 'n8n-workflow';

import {
	describeNetworkFailure,
	eitherSignal,
	isTimeoutFailure,
	RESULT_ARTIFACTS,
	storageOrigin,
} from './GenericFunctions';
import {
	bodyBytes,
	guardBody,
	readCapped,
	readRefusalPrefix,
	storageFailure,
	storageReadDeadline,
	type StorageReadFailure,
	type TakeBytes,
} from './StorageReads';

/** The field of the results body that maps each artifact handed back by reference to its link. */
export const ARTIFACT_LINKS_FIELD = 'artifact_links';

/**
 * The cap on the bytes of all the artifacts one item fetches by reference together. The route
 * hands back by reference only what passes a budget of about 10 MB, so an artifact past it is
 * large, but a run whose files together pass this cap would fill the n8n worker's memory.
 */
export const REFERENCED_ARTIFACTS_ITEM_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The deadline of one artifact's read from storage. Its size is not known before the read, so it
 * is a fixed five minutes, room for tens of MiB over a slow link.
 */
export const REFERENCED_ARTIFACT_TIMEOUT_MS = 5 * 60_000;

/** The artifact whose stored file is the envelope of two response fields. */
const TOKENS_USAGES = 'tokens_usages';

/** The message a read's stream is destroyed with when its deadline passes or something else stops it. */
const READ_STOPPED_MESSAGE = 'The read of a result artifact from storage was stopped.';

/** What a failed fetch is told by: the item and the run. */
interface FetchContext {
	ctx: IExecuteFunctions;
	itemIndex: number;
	runId: string;
}

/**
 * The item error for an artifact handed back by reference that could not be fetched: the
 * artifact and why in the message, the reason in the description, never the link. It names the
 * run, which completed and can be read again.
 */
function fetchError(
	scope: FetchContext,
	artifact: string,
	failure: StorageReadFailure,
	description?: string,
): NodeOperationError {
	const facts = [`Artifact: ${artifact}`, `Reason: ${failure.reason}`];
	if (description) facts.push(description);
	return new NodeOperationError(
		scope.ctx.getNode(),
		`The run completed, but its ${artifact} was handed back by reference, as a link to its stored file, because inline it would have made the results too large to send, and the node could not fetch it: ${failure.detail} Fetch it again with the "Get Run Result" operation and pipeline_run_id "${scope.runId}".`,
		{ itemIndex: scope.itemIndex, description: facts.join(' | ') },
	);
}

function formatMiB(bytes: number): string {
	const mib = bytes / (1024 * 1024);
	return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}

function overItemCap(): StorageReadFailure {
	return {
		reason: 'item_too_large',
		detail: `with the artifacts fetched beside it, it is over the ${formatMiB(REFERENCED_ARTIFACTS_ITEM_MAX_BYTES)} the node fetches into one item.`,
	};
}

/** The signed link of one entry of `artifact_links`, or `undefined` when the entry holds no http(s) link. */
function linkOf(entry: unknown): string | undefined {
	if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
	const url = (entry as { url?: unknown }).url;
	return typeof url === 'string' && storageOrigin(url) !== undefined ? url : undefined;
}

/** The JSON document a stored artifact's bytes hold, or why they hold none. */
function decodeArtifact(bytes: Buffer): { value: unknown } | StorageReadFailure {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return { reason: 'not_utf8', detail: 'its stored file is not UTF-8 text.' };
	}
	try {
		return { value: JSON.parse(text) as unknown };
	} catch {
		return { reason: 'not_json', detail: 'its stored file is not JSON.' };
	}
}

/**
 * The bytes of one artifact's stored file, read from its signed link under
 * {@link REFERENCED_ARTIFACT_TIMEOUT_MS} linked with `stopSignal`, which fires when the execution
 * is cancelled or another artifact of the item failed. Every failure is described without the link.
 */
async function readArtifactLink(
	scope: FetchContext,
	artifact: string,
	link: string,
	stopSignal: AbortSignal,
	take: TakeBytes,
	remaining: () => number,
): Promise<Buffer> {
	const { ctx } = scope;
	const origin = storageOrigin(link) ?? 'storage';
	const cancelSignal = ctx.getExecutionCancelSignal();
	const { deadline, signal, release } = storageReadDeadline(REFERENCED_ARTIFACT_TIMEOUT_MS, stopSignal);

	const failed = (error: unknown): NodeOperationError => {
		const description = `Network failure: ${describeNetworkFailure(error)}.`;
		if (cancelSignal?.aborted) {
			return new NodeOperationError(
				ctx.getNode(),
				"The run's result artifacts were being fetched from storage when the execution was cancelled.",
				{ itemIndex: scope.itemIndex },
			);
		}
		if (deadline.aborted || isTimeoutFailure(error)) {
			return fetchError(
				scope,
				artifact,
				{ reason: 'timeout', detail: `reading it from storage did not finish within ${Math.round(REFERENCED_ARTIFACT_TIMEOUT_MS / 1000)} s.` },
				description,
			);
		}
		if (stopSignal.aborted) {
			return fetchError(scope, artifact, {
				reason: 'stopped',
				detail: 'its read was stopped when another artifact of the result failed to be fetched.',
			});
		}
		return fetchError(
			scope,
			artifact,
			{ reason: 'network', detail: `storage at ${origin} could not be reached; this n8n instance must be able to reach it.` },
			description,
		);
	};

	try {
		let response: IN8nHttpFullResponse | undefined;
		let failure: unknown;
		try {
			response = (await ctx.helpers.httpRequest({
				method: 'GET' as IHttpRequestMethods,
				url: link,
				encoding: 'stream',
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				disableFollowRedirect: true,
				abortSignal: signal,
			})) as IN8nHttpFullResponse;
		} catch (error) {
			failure = error;
		}
		if (response === undefined) throw failed(failure);

		const body: unknown = response.body;
		const guarded = guardBody(body, signal, { stoppedMessage: READ_STOPPED_MESSAGE });
		const stream = guarded.stream;
		try {
			const statusCode = response.statusCode;
			if (statusCode < 200 || statusCode >= 300) {
				const prefix = await readRefusalPrefix(body);
				throw fetchError(scope, artifact, storageFailure(statusCode, prefix.toString('utf8')));
			}
			const declared = Number((response.headers ?? {})['content-length']);
			if (Number.isFinite(declared) && declared > remaining()) throw fetchError(scope, artifact, overItemCap());
			let bytes: Buffer | 'too_large' | 'item_too_large';
			try {
				if (stream) {
					bytes = await readCapped(stream, REFERENCED_ARTIFACTS_ITEM_MAX_BYTES, take);
				} else {
					const whole = bodyBytes(body);
					bytes = take(whole.length) ? whole : 'item_too_large';
				}
			} catch (error) {
				throw failed(error);
			}
			if (bytes === 'too_large' || bytes === 'item_too_large') throw fetchError(scope, artifact, overItemCap());
			return bytes;
		} finally {
			guarded.release();
		}
	} finally {
		release();
	}
}

/**
 * A `200` results body with every artifact the node asked for that the route handed back by
 * reference fetched from its link and put in its field, the `tokens_usages` envelope unpacked onto
 * `tokens_usages` and `usage_assembly_error`, and `artifact_links` dropped. The body passed in is
 * never changed: a new one is returned, or the same one when it carries no `artifact_links` or is
 * not a JSON object. A link to an artifact the node did not ask for is dropped unread, and so is
 * every link of a body still being written (`main_stuff` null with no link of its own), which the
 * caller reads again.
 *
 * An artifact that cannot be fetched (a malformed link, storage unreachable or refusing, a file
 * that is not JSON, over the item's cap or past the deadline) fails the item naming the artifact,
 * why, and the run to fetch again.
 */
export async function loadReferencedArtifacts(
	ctx: IExecuteFunctions,
	result: IDataObject,
	itemIndex: number,
): Promise<IDataObject> {
	// A body that is not a JSON object (an empty body, an HTML page from a Base URL that is not the
	// API) carries no links: it goes on to the completed-run check as it came.
	if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
	if (!(ARTIFACT_LINKS_FIELD in result)) return result;
	const { [ARTIFACT_LINKS_FIELD]: links, ...filled } = result;
	if (links === null || links === undefined) return filled;
	// A `main_stuff` that is null with no link was not written yet: the read is mid-write and will be
	// repeated, so nothing is fetched for it, and the links are dropped unread.
	const linkedMainStuff =
		typeof links === 'object' && !Array.isArray(links) && 'main_stuff' in (links as Record<string, unknown>);
	if ((filled.main_stuff === null || filled.main_stuff === undefined) && !linkedMainStuff) return filled;
	const runId = typeof result.pipeline_run_id === 'string' ? result.pipeline_run_id : '';
	const scope: FetchContext = { ctx, itemIndex, runId };
	if (typeof links !== 'object' || Array.isArray(links)) {
		throw new NodeOperationError(
			ctx.getNode(),
			`The run completed, but the results answer's ${ARTIFACT_LINKS_FIELD} is not an object of links, so the artifacts it hands back by reference could not be fetched. Fetch it again with the "Get Run Result" operation and pipeline_run_id "${runId}"; if this persists, report the run to Pipelex support.`,
			{ itemIndex },
		);
	}

	const asked = new Set<string>(RESULT_ARTIFACTS);
	const wanted: Array<{ artifact: string; link: string }> = [];
	for (const [artifact, entry] of Object.entries(links as Record<string, unknown>)) {
		if (!asked.has(artifact)) continue;
		const link = linkOf(entry);
		if (link === undefined) {
			throw fetchError(scope, artifact, {
				reason: 'malformed_link',
				detail: 'its entry in artifact_links holds no http(s) link.',
			});
		}
		wanted.push({ artifact, link });
	}
	if (wanted.length === 0) return filled;

	// The first failure stops the reads in flight, through one signal linked with the execution's
	// cancel signal; the item then fails with that first failure, once every read has settled.
	const stopReads = new AbortController();
	const cancelSignal = ctx.getExecutionCancelSignal();
	const stopping = cancelSignal ? eitherSignal(cancelSignal, stopReads.signal) : undefined;
	const stopSignal = stopping?.signal ?? stopReads.signal;

	let held = 0;
	const take: TakeBytes = (bytes) => {
		held += bytes;
		return held <= REFERENCED_ARTIFACTS_ITEM_MAX_BYTES;
	};
	const remaining = (): number => REFERENCED_ARTIFACTS_ITEM_MAX_BYTES - held;

	let firstFailure: unknown;
	const documents = new Map<string, unknown>();
	try {
		await Promise.all(
			wanted.map(async ({ artifact, link }) => {
				try {
					const bytes = await readArtifactLink(scope, artifact, link, stopSignal, take, remaining);
					const decoded = decodeArtifact(bytes);
					if (!('value' in decoded)) throw fetchError(scope, artifact, decoded);
					documents.set(artifact, decoded.value);
				} catch (error) {
					if (firstFailure === undefined) {
						firstFailure = error;
						stopReads.abort();
					}
				}
			}),
		);
	} finally {
		stopping?.unlink();
	}
	if (firstFailure !== undefined) throw firstFailure;

	for (const [artifact, document] of documents) {
		if (artifact === TOKENS_USAGES) {
			// The envelope the runner wrote, unpacked as the route unpacks it inline: anything but an
			// object reads as an empty envelope.
			const envelope =
				document !== null && typeof document === 'object' && !Array.isArray(document)
					? (document as Record<string, unknown>)
					: {};
			filled.tokens_usages = (envelope.tokens_usages ?? null) as IDataObject['tokens_usages'];
			filled.usage_assembly_error = (envelope.usage_assembly_error ?? null) as IDataObject['usage_assembly_error'];
		} else {
			filled[artifact] = document as IDataObject[string];
		}
	}
	return filled;
}
