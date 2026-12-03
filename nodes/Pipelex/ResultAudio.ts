/**
 * Result audio — every `Audio` of a run's `main_stuff` handed on as n8n binary data.
 *
 * An `Audio` (`native.Audio`, MTHDS standard 10.0.0, or a concept refining it) is a stored file:
 * `{ url, mime_type, filename, title, duration_seconds, source_text }`, its `url` a
 * `pipelex-storage://` reference. A workflow that receives generated speech wants the file itself,
 * to send in a mail, post to a chat or save to a drive, so the node downloads each one into the
 * item's binary data, as the File resource's Download does, and leaves its JSON content in
 * `main_stuff` as the run wrote it. An `Image` or a `Document` result is not downloaded: its JSON
 * content alone is handed on, as before.
 *
 * The rules, shared with the stored texts' loading (`StoredTexts.ts`):
 *
 * - **Which values are audio is decided by concept, never by URL or MIME type.** The concept at
 *   each path comes from the run's own artifacts: the main stuff's concept from `working_memory`,
 *   its structure from the first `output_form` / `input_form` node naming it, else the native's
 *   own shape. A result that does not say (no working memory, or a concept of the method's own
 *   that no form describes) while something in `main_stuff` is shaped like an audio content is
 *   waited for by the poll, as the forms the runtime writes after `main_stuff` are, and past the
 *   wait fails the item rather than hand on a result missing its files
 *   ({@link lacksAudioConcepts}).
 * - **Only the platform's references and `data:` URLs are read.** A `pipelex-storage://` reference
 *   is resolved through `POST /v1/resolve-storage-url/bulk` and its signed link streamed from
 *   storage into n8n's binary data store; a `data:` URL is decoded where it is. An `Audio` under
 *   any other URL, which a method can pass through from its inputs, is left as its JSON content
 *   with no binary: the node never reads a host the workflow did not choose.
 *
 * Each file lands in its own binary field, in walk order: the first in `data`, n8n's default, the
 * next in `data_1`, `data_2`, and so on. The item's `binary_fields` maps each field to the path of
 * its `Audio` in `main_stuff` (`{ "data": "$" }` for a method whose output is one `Audio`). A file
 * that cannot be read fails the item, naming its path and the run, which completed and can be
 * fetched again with Get Run Result.
 */

import {
	NodeOperationError,
	type IBinaryData,
	type IBinaryKeyData,
	type IDataObject,
	type IExecuteFunctions,
} from 'n8n-workflow';

import { RUN_RESULT_DOWNLOAD_ADVICE, binaryFileNameOf, downloadFromLink, fileExtensionOf } from './FileFunctions';
import { scalarText, type ApiConnection } from './GenericFunctions';
import {
	DEFAULT_CONTENT_TYPE,
	MAX_UPLOAD_BYTES,
	extensionForContentType,
	guessContentType,
} from './PipelexApiShapes';
import {
	DATA_URL_SCHEME,
	decodeDataUrl,
	expiresSoon,
	isStorageReference,
	mainStuffDescribed,
	mainStuffNode,
	renderPath,
	resolveReferences,
	walkDescribed,
	type FormNode,
	type LoadContext,
	type LoadSubject,
	type PathSegment,
	type Resolution,
} from './StoredTexts';

// ── Constants ────────────────────────────────────────────────────────

/** The native concept of a stored audio file. */
export const AUDIO_CONCEPT = 'native.Audio';

/** The input-form kind of an `Audio` field, since MTHDS standard 10.0.0. */
const AUDIO_FORM_KIND = 'audio';

/** The prefix every audio MIME type starts with. */
const AUDIO_TYPE_PREFIX = 'audio/';

/** The binary field the first audio file lands in: n8n's default. */
export const FIRST_AUDIO_BINARY_FIELD = 'data';

/** The item's map from each audio binary field to the path of its `Audio` in `main_stuff`. */
export const BINARY_FIELDS_KEY = 'binary_fields';

/** A file's name when its content names none and its reference gives none either. */
const FALLBACK_AUDIO_NAME = 'audio';

/** How the bulk resolve's messages name what the node loads here. */
const AUDIO_SUBJECT: LoadSubject = { located: 'its audio files', loading: 'The audio files' };

// ── Finding the audio ────────────────────────────────────────────────

/** Whether a descriptor node describes one `Audio`: its kind is `audio`, or its concept is or refines `native.Audio`. */
export function isAudioNode(node: FormNode | undefined): boolean {
	if (node === undefined || node.kind === 'list') return false;
	if (node.kind === AUDIO_FORM_KIND) return true;
	return [node.concept_ref, ...(node.refines ?? [])].includes(AUDIO_CONCEPT);
}

/** One `Audio` the walk found: where it sits in `main_stuff`, its `url`, and its content. */
export interface AudioSite {
	segments: PathSegment[];
	url: string;
	content: Record<string, unknown>;
}

/** Every `Audio` carrying a string `url` in `value`, in walk order, the concept at each path read off `node`. */
export function findAudioFiles(value: unknown, node: FormNode): AudioSite[] {
	const sites: AudioSite[] = [];
	walkDescribed(value, node, (current, described, segments) => {
		if (!isAudioNode(described)) return false;
		if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
			const content = current as Record<string, unknown>;
			if (typeof content.url === 'string' && content.url.length > 0) {
				sites.push({ segments, url: content.url, content });
			}
		}
		return true;
	});
	return sites;
}

/** Whether a `url` is one the node downloads: a Pipelex storage reference or a `data:` URL. */
function isDownloadable(url: string): boolean {
	return isStorageReference(url) || url.startsWith(DATA_URL_SCHEME);
}

/**
 * Whether a file content's type is audio: its `mime_type` when it has one, else, for an `Audio`
 * whose type nobody recorded (an untyped upload a method passes through), the type its `filename`
 * or its reference's extension says, or the type a `data:` URL states.
 */
function typedAsAudio(fields: Record<string, unknown>, url: string): boolean {
	const declared = scalarText(fields.mime_type).toLowerCase();
	if (declared) return declared.startsWith(AUDIO_TYPE_PREFIX);
	if (url.startsWith(DATA_URL_SCHEME)) return url.slice(DATA_URL_SCHEME.length).trim().toLowerCase().startsWith(AUDIO_TYPE_PREFIX);
	const named = scalarText(fields.filename) || referenceName(url);
	return guessContentType(named).startsWith(AUDIO_TYPE_PREFIX);
}

/**
 * Whether a value holds anything shaped like an audio content the node would download: an object
 * with a `url` that is a storage reference or a `data:` URL, typed as audio ({@link typedAsAudio}).
 * An `Audio` under any other URL is never downloaded, so it never makes the poll wait for its concept.
 */
export function mayHoldAudio(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(mayHoldAudio);
	if (typeof value !== 'object' || value === null) return false;
	const fields = value as Record<string, unknown>;
	if (typeof fields.url === 'string' && isDownloadable(fields.url) && typedAsAudio(fields, fields.url)) return true;
	return Object.values(fields).some(mayHoldAudio);
}

/**
 * Whether a completed result cannot say which values of its `main_stuff` are audio while
 * something there is shaped like one ({@link mayHoldAudio}): the working memory names no main
 * stuff, or its concept is the method's own and no form describes it. The poll waits through it
 * as it waits for the stored texts' forms, and {@link loadResultAudio} fails the item past it.
 */
export function lacksAudioConcepts(result: IDataObject): boolean {
	if (result.main_stuff === undefined || result.main_stuff === null) return false;
	if (!mayHoldAudio(result.main_stuff)) return false;
	return !mainStuffDescribed(result);
}

/** The binary field of the `index`-th audio file of an item: `data`, then `data_1`, `data_2`, … */
export function audioBinaryField(index: number): string {
	return index === 0 ? FIRST_AUDIO_BINARY_FIELD : `${FIRST_AUDIO_BINARY_FIELD}_${index}`;
}

/** The last segment of a reference's path, or `''`: `pipelex-storage://…/speech.mp3` gives `speech.mp3`. */
function referenceName(url: string): string {
	if (url.startsWith(DATA_URL_SCHEME)) return '';
	const path = url.split(/[?#]/)[0];
	const slash = path.lastIndexOf('/');
	return slash < 0 ? '' : path.slice(slash + 1);
}

/**
 * The name and MIME type a downloaded audio file takes: the content's `filename`, else its
 * `title`, else the last segment of its reference, made safe as a file name
 * ({@link binaryFileNameOf}) and given the extension of its MIME type when it does not already end
 * in an audio extension (`Episode 1.2` typed `audio/mpeg` gives `Episode 1.2.mp3`); the type
 * is the content's `mime_type`, else the one its name's extension says, else none, and n8n reads
 * it from the name.
 */
export function describeAudioFile(site: AudioSite): { fileName: string; mimeType: string | undefined } {
	const declared = scalarText(site.content.mime_type);
	const named =
		scalarText(site.content.filename) || scalarText(site.content.title) || referenceName(site.url) || FALLBACK_AUDIO_NAME;
	let fileName = binaryFileNameOf(named);
	// A dot inside a title (`Episode 1.2`, `Mr.Smith`) is not an audio extension: the type's own is
	// added whenever the name's last segment does not name an audio type.
	if (declared && !guessContentType(fileName).startsWith(AUDIO_TYPE_PREFIX)) {
		const extension = extensionForContentType(declared);
		if (extension) fileName = `${fileName}.${extension}`;
	}
	const guessed = guessContentType(fileName);
	const mimeType = declared || (guessed === DEFAULT_CONTENT_TYPE ? undefined : guessed);
	return { fileName, mimeType };
}

// ── Loading ──────────────────────────────────────────────────────────

/** A completed result with its audio files as binary data, and the map from each field to its path. */
export interface ResultWithAudio {
	json: IDataObject;
	binary?: IBinaryKeyData;
}

/** The item error for an audio file that could not be read: its path, why, and the run to fetch again. */
function audioError(load: LoadContext, site: AudioSite, detail: string, description?: string): NodeOperationError {
	return new NodeOperationError(
		load.ctx.getNode(),
		`The run completed, but the audio file at ${renderPath(site.segments)} in main_stuff could not be downloaded: ${detail} Fetch it again with the "Get Run Result" operation and pipeline_run_id "${load.runId}".`,
		{ itemIndex: load.itemIndex, ...(description ? { description } : {}) },
	);
}

/** A message as a clause that ends in a period. */
function sentence(text: string): string {
	const trimmed = text.trim();
	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Store one audio file as n8n binary data: a `data:` URL decoded, a storage reference streamed
 * from its signed link. The binary carries the safe name, its own extension and no directory,
 * whatever n8n's reading of the name.
 */
async function storeAudio(
	load: LoadContext,
	conn: ApiConnection,
	site: AudioSite,
	resolutions: Map<string, Resolution>,
): Promise<IBinaryData> {
	const { ctx, itemIndex } = load;
	const { fileName, mimeType } = describeAudioFile(site);
	let binary: IBinaryData;
	if (site.url.startsWith(DATA_URL_SCHEME)) {
		const decoded = decodeDataUrl(site.url, MAX_UPLOAD_BYTES);
		if (decoded === 'malformed') throw audioError(load, site, 'its data: URL does not decode.');
		if (decoded === 'too_large') {
			throw audioError(load, site, `it is over the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB Pipelex holds in one file.`);
		}
		binary = await ctx.helpers.prepareBinaryData(decoded, fileName, mimeType);
	} else {
		let resolution = resolutions.get(site.url) as Resolution;
		// A link resolved while earlier files were downloaded is resolved again just before its read.
		if ('link' in resolution && expiresSoon(resolution)) {
			resolution = (await resolveReferences(load, conn, [site.url], ctx.getExecutionCancelSignal())).get(
				site.url,
			) as Resolution;
		}
		if (!('link' in resolution)) {
			throw audioError(load, site, sentence(resolution.detail), `Reference: ${site.url} | Reason: ${resolution.reason}`);
		}
		try {
			// No size is stated for an audio file, so the read is given the deadline of the largest
			// file Pipelex holds. Its failures advise nothing of their own: retrying the item could
			// start a new run, and the item's error says to fetch the result again ({@link audioError}).
			binary = await downloadFromLink(
				ctx,
				{ url: resolution.link, fileName, size: MAX_UPLOAD_BYTES, advice: RUN_RESULT_DOWNLOAD_ADVICE },
				itemIndex,
				async (body) => await ctx.helpers.prepareBinaryData(body, fileName, mimeType),
			);
		} catch (error) {
			if (ctx.getExecutionCancelSignal()?.aborted) {
				throw new NodeOperationError(ctx.getNode(), `${AUDIO_SUBJECT.loading} were being downloaded when the execution was cancelled.`, {
					itemIndex,
				});
			}
			const message = error instanceof Error ? error.message : String(error);
			const described = (error as { description?: unknown }).description;
			throw audioError(load, site, sentence(message), typeof described === 'string' ? described : undefined);
		}
	}
	binary.fileName = fileName;
	delete binary.directory;
	const extension = fileExtensionOf(fileName);
	if (extension) binary.fileExtension = extension;
	else delete binary.fileExtension;
	return binary;
}

/**
 * A completed result with every `Audio` of its `main_stuff` downloaded into the item's binary
 * data, one field per file in walk order ({@link audioBinaryField}), and `binary_fields` mapping
 * each field to its path. The result passed in is never changed: the same one is returned, with no
 * binary, when there is nothing to download. Files are read one after another, one bulk resolve
 * locating them all first; the first that fails fails the item.
 */
export async function loadResultAudio(
	ctx: IExecuteFunctions,
	conn: ApiConnection,
	result: IDataObject,
	itemIndex: number,
): Promise<ResultWithAudio> {
	if (result.main_stuff === undefined || result.main_stuff === null) return { json: result };
	const runId = typeof result.pipeline_run_id === 'string' ? result.pipeline_run_id : '';
	if (lacksAudioConcepts(result)) {
		throw new NodeOperationError(
			ctx.getNode(),
			`The run completed, but its result does not say which of its values are audio files (its working_memory or its output_form is missing), so they could not be downloaded. Fetch it again in a moment with the "Get Run Result" operation and pipeline_run_id "${runId}"; if this persists, report the run to Pipelex support.`,
			{ itemIndex },
		);
	}
	const node = mainStuffNode(result);
	if (node === null) return { json: result };
	const sites = findAudioFiles(result.main_stuff, node).filter((site) => isDownloadable(site.url));
	if (sites.length === 0) return { json: result };

	const load: LoadContext = { ctx, itemIndex, runId, subject: AUDIO_SUBJECT };
	const references = [...new Set(sites.map((site) => site.url).filter(isStorageReference))];
	const resolutions =
		references.length > 0
			? await resolveReferences(load, conn, references, ctx.getExecutionCancelSignal())
			: new Map<string, Resolution>();

	const binary: IBinaryKeyData = {};
	const fields: Record<string, string> = {};
	for (const [index, site] of sites.entries()) {
		const field = audioBinaryField(index);
		binary[field] = await storeAudio(load, conn, site, resolutions);
		fields[field] = renderPath(site.segments);
	}
	return { json: { ...result, [BINARY_FIELDS_KEY]: fields }, binary };
}
