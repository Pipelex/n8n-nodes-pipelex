/**
 * REPLICATED Pipelex hosted-API wire shapes — the run-lifecycle shapes
 * hand-copied from `pipelex-sdk-js` v0.10.0, the upload shapes (the section
 * "Binary inputs: the upload grant" at the end) from `pipelex-sdk-js` v0.26.0.
 * **This file must never import `@pipelex/sdk`, and the SDK must never
 * be a dependency of this package — not runtime, not dev.** n8n community nodes
 * ship with zero dependencies (`@n8n/scan-community-package` rejects any
 * `dependencies` entry), so the minimal wire shapes of the hosted Pipelex API
 * (`/v1/*`) are replicated here instead.
 *
 * **`pipelex-sdk-js` IS THE SOURCE OF TRUTH for this file.** It was previously
 * copied from `mthds-js`, which no longer owns the durable run lifecycle — that
 * moved to `@pipelex/sdk`, and `mthds-js` is the pure MTHDS Protocol only. That
 * stale pointer is exactly how this file drifted for ten SDK releases, so keep
 * the list below accurate.
 *
 * ## How to re-sync (the whole procedure — there is no automation)
 *
 * Nothing in this repo can detect that the SDK moved: replication means no
 * import, and no import means no programmatic comparison. Re-syncing is a
 * deliberate, manual read of the sibling repo:
 *
 * 1. Read `pipelex-sdk-js/CHANGELOG.md` from the version stamped above forward.
 * 2. Diff these files against what is replicated here:
 *    - `pipelex-sdk-js/src/runs.ts`   → `RunStatus`, `RunResults`,
 *      `TokensUsageRecord`, and the result-state semantics adapted in
 *      `GenericFunctions.mapResultResponse` (202/503 → running, 200 →
 *      completed, 409 → failed)
 *    - `pipelex-sdk-js/src/client.ts` → `start` / `getRunResult` (incl. the
 *      `main_stuff` invariant and `DEFAULT_DEGRADED_RETRY_SECONDS`)
 *    - `mthds/protocol` (`options.ts`, `models.ts`) → the `RunRequest` /
 *      `StartRequest` field set, `RunResultStart`, and the run-source
 *      exclusivity rules replicated in `GenericFunctions.runSourceError`
 *    - `pipelex-sdk-js/src/product-models.ts` → `UploadGrantRequest` /
 *      `UploadGrant` (the SDK's `UploadGrantInput` / `UploadGrant`)
 *    - `pipelex-sdk-js/src/upload-grant.ts` → the storage `PUT` and its error
 *      mapping, adapted in `GenericFunctions.putToStorage` /
 *      `GenericFunctions.storageRefusalMessage`, and the default time limit in
 *      `uploadTimeoutMs`
 *    - `pipelex-sdk-js/src/upload.ts` → `guessContentType` (the extension table)
 *      and the grant route's own refusals, adapted in
 *      `GenericFunctions.requestUploadGrant`
 *    - `pipelex-sdk-js/src/stored-texts.ts` and `loadStoredTexts` in
 *      `pipelex-sdk-js/src/artifacts.ts` (v0.69.0) → which values of
 *      `main_stuff` are stored texts and how they are loaded through
 *      `POST /v1/resolve-storage-url/bulk`, replicated in `StoredTexts.ts`
 * 3. Port the changes, **bump the version stamped in the first paragraph**, and
 *    update the pins in `test/WireContract.test.ts` (they fail on purpose when a
 *    wire field name or status mapping changes, so the edit is never silent).
 * 4. Note it in `CHANGELOG.md`.
 *
 * The server is the final authority where the SDK and the platform disagree —
 * see `working_memory` on `RunResults` for the one case where they do.
 *
 * ## Deliberate divergences from the SDK — do NOT "fix" these on a sync
 *
 * The SDK is a library; this is a workflow node running under n8n's execution
 * caps, where a usable item beats a thrown exception. These differences are
 * intentional:
 *
 * | | `@pipelex/sdk` | this node |
 * |---|---|---|
 * | poll base interval | 2s, raised by `Retry-After` | none — purely `Retry-After` (5s when absent) |
 * | wait ceiling | 20 min (`DEFAULT_WAIT_TIMEOUT_MS`) | `Max Wait`, default 300s; `0` = unbounded |
 * | on ceiling exceeded | throws `RunTimeoutError` | returns a "still running" ITEM carrying the run id |
 * | sustained 503 | no ceiling | bounded by `MAX_CONSECUTIVE_DEGRADED` |
 * | `/v1/version` handshake | gates the lifecycle, throws `RunLifecycleUnavailableError` | skipped; folded into `NOT_FOUND_MESSAGE` |
 * | upload route for a caller holding key and bytes | `uploadFile`: base64 JSON to `POST /v1/upload` | the grant: `POST /v1/upload/grant`, then the raw bytes `PUT` to storage |
 * | a storage failure that may have written the object | retry with the same grant (the caller's choice) | never: each attempt asks a new grant |
 * | cancelling an upload | the caller's `signal` | the n8n execution's cancel signal |
 * | an `Audio` in `main_stuff` | left as its JSON content | also downloaded as binary data on the item (`ResultAudio.ts`) |
 *
 * Why the grant rather than `uploadFile`'s base64 body: the API gateway's
 * request quota caps a base64 `POST /v1/upload` near 7.5 MiB, while a file sent
 * with a grant crosses neither the gateway nor the platform, so the service's
 * own limit (`MAX_UPLOAD_MIB` on the platform, reported as `max_bytes`) is the
 * only cap. A file
 * arriving from a mail or drive trigger routinely exceeds the smaller one. The
 * stored object is the one `/v1/upload` would have written.
 */

import type { IDataObject } from 'n8n-workflow';

/**
 * Hosted run lifecycle status — mirrors `@pipelex/sdk`'s `RunStatus` (which
 * mirrors `pipelex_shared.schemas.run.RunStatus`). Run states are a
 * hosted-implementation concept; the MTHDS Protocol defines none. This is the
 * vocabulary of RunPublic-shaped payloads, which carry `status` (the ack
 * carries `state`). `STARTED` is deprecated server-side, kept for historical rows.
 */
export type RunStatus =
	| 'PENDING'
	| 'STARTED'
	| 'RUNNING'
	| 'COMPLETED'
	| 'FAILED'
	| 'CANCELLED'
	| 'TERMINATED'
	| 'TIMED_OUT';

/**
 * Body of `POST /v1/start` — the subset of the protocol's `StartRequest` (plus
 * the hosted `method_id` extension) this node sends. Field names are the
 * protocol's snake_case, forwarded verbatim.
 *
 * Deliberately NOT included:
 * - `pipeline_run_id` — the hosted API rejects a client-supplied run id with a
 *   422 by design (the StartAck's id is always authoritative).
 * - `callback_urls` — webhooks need a receivable endpoint; the node polls instead.
 * - `bundle_b64` — the API accepts the method bundle as a base64 zip as well as
 *   a `files` map, but the node exposes ONE way to send a method (paste it, plus
 *   Python files if it needs them). A second encoding is a third run source in
 *   the editor for no user-visible gain.
 *
 * `method_id` is the HOSTED extension (a stored method in the active org's
 * catalog). It is a method selector, sent exactly as the user typed it (trimmed
 * of surrounding whitespace, nothing else): a bare `mt_…` names the method's
 * latest published version, `mt_…@<n>` the published version `n`, and
 * `mt_…@draft` the draft. The hosted API parses the suffix; the node neither
 * checks nor rewrites it, and it travels in the JSON body, never in a URL, so
 * the `@` needs no encoding.
 *
 * `files` is the PIPELEX-API method-bundle extension: the whole method (the
 * `.mthds` plus its `funcs/*.py`, `structures/*.py` and an optional
 * `requirements.txt`) rather than only inline `.mthds` text — the only way to
 * run a method whose custom PipeFunc Python must travel with it. The node
 * assembles it from the pasted method + Python files; see `assembleRunSources`.
 */
export interface HostedStartBody {
	pipe_code?: string;
	mthds_contents?: string[];
	method_id?: string;
	inputs?: Record<string, unknown>;
	output_name?: string;
	output_multiplicity?: string;
	dynamic_output_concept_ref?: string;
	/** Method bundle as a `{ relativePath: text }` map. Never sent beside `mthds_contents`. */
	files?: Record<string, string>;
}

/**
 * Ack of a started execution — `POST /v1/start` 202.
 *
 * The protocol's `RunResultStart` guarantees `pipeline_run_id` ONLY and is
 * extension-open; `state`, `created_at` and `method_version` are hosted
 * extension fields the platform's `StartAck` adds
 * (`platform/routers/v1/execution.py`). They are
 * typed optional here to match that contract, and `state` is an open `string`
 * rather than a closed union because the server types it `str` — the protocol
 * has no `RunState` enum to close it against.
 */
export interface StartAck {
	pipeline_run_id: string;
	/** Hosted extension — the runner's ack vocabulary (e.g. `STARTED`). Open string server-side. */
	state?: string;
	/** Hosted extension — ISO timestamp the run row was created. */
	created_at?: string;
	/**
	 * Hosted extension — which content of the stored method a run started from a
	 * `method_id` runs: the published version's number (the one a bare id
	 * resolved to, or the pinned one), or `draft`. Taken from the platform's
	 * `StartAck`, which leaves it out of the body for every other run; `null` is
	 * typed too, for a server that sends the key empty instead.
	 */
	method_version?: number | 'draft' | null;
	/** Further server-specific fields, preserved rather than dropped. */
	[extension: string]: unknown;
}

/**
 * One inference call's token usage — mirrors `@pipelex/sdk`'s `TokensUsageRecord`.
 *
 * Every field is optional and the index signature is open on purpose: records
 * the current runtime emits carry the full key set, but durable artifacts
 * written before the contract shipped are relayed verbatim and never migrated
 * (such a record arrives with no `cost` and no `pipe_code`, keeping its legacy
 * `job_metadata` / `unit_costs`). The enum-ish fields stay `string` — open sets
 * on the wire — so runtime enum churn is non-breaking.
 */
export interface TokensUsageRecord {
	/** Kind of inference. Known values: `llm`, `img_gen`, `extract`, `search`. */
	model_type?: string | null;
	/** Human model name (e.g. `gpt-4o`). */
	inference_model_name?: string | null;
	/** Provider/platform model id (e.g. `gpt-4o-2024-11-20`). */
	inference_model_id?: string | null;
	/** The pipe that made the call — what makes per-pipe cost attribution possible. */
	pipe_code?: string | null;
	job_category?: string | null;
	unit_job_id?: string | null;
	/**
	 * Raw provider-reported token counts by category (`input`, `input_cached`,
	 * `output`, `output_reasoning`, …). NOT additive — `input` is the joined
	 * total and `input_cached` a subset of it, so summing them double-counts.
	 */
	nb_tokens_by_category?: Record<string, number> | null;
	/**
	 * Computed USD cost of this call. `null` when the model has no rate table at
	 * all (own-GPU, mock, dry run); `0` means a rate table existed and priced the
	 * call at zero. There is no run-level aggregate — sum the records.
	 */
	cost?: number | null;
	started_at?: string | null;
	completed_at?: string | null;
	/** Legacy fields on a pre-contract artifact relayed verbatim. */
	[extension: string]: unknown;
}

/**
 * Result artifacts for a completed run — `GET /v1/runs/{pipeline_run_id}/results`
 * 200. Mirrors `@pipelex/sdk`'s `RunResults` (synced to v0.28.0 for this read),
 * with the hosted route's `working_memory` (see below).
 *
 * **Absent versus null.** The node narrows the read with `?artifacts=`
 * (`GenericFunctions.RESULT_ARTIFACTS`): an artifact it did not select is ABSENT
 * from the body, a selected one the run has not written is `null`. So every
 * field below except `pipeline_run_id` and `main_stuff` is optional, and
 * `graph_spec` is absent unless the platform predates the parameter.
 */
export interface RunResults {
	pipeline_run_id: string;
	/**
	 * The resolved main output content — **always present for a completed run**
	 * (the pipelex >= 0.37 main-stuff invariant, enforced in
	 * `GenericFunctions.mapResultResponse`; the SDK raises `MissingMainStuffError`
	 * for the same case). Typed `unknown` because the content is polymorphic: a
	 * list output renders to the `{ "items": [...] }` envelope (pipelex's
	 * `ListContent` JSON, which the platform relays as stored), a structured
	 * output to an object of its fields. The stored-text walk also accepts a list
	 * as a bare array. It is never absent.
	 */
	main_stuff: unknown;
	/** Method graph spec (`graphspec.json`); null if missing mid-write. NOT
	 * selected by the node's results read, so absent on a current platform; a
	 * platform predating `?artifacts=` still sends it, and the node strips it
	 * from its output (heavy visualization artifact). */
	graph_spec?: unknown;
	/**
	 * The run's I/O artifacts — the MTHDS standard's `PipeIOContracts`,
	 * `InputForm` and `OutputForm`, each keyed by namespaced `pipe_ref`. Opaque
	 * to this node and relayed to the n8n output as received. `null` when the
	 * run did not write them (an older run, a declined or failed I/O
	 * description, or a mid-write read).
	 */
	pipe_io_contracts?: unknown;
	input_form?: unknown;
	output_form?: unknown;
	/**
	 * Full working memory of the run — every named stuff, not just the main
	 * output (`working_memory.json`); null if missing mid-write. Relayed to the
	 * n8n output (unlike `graph_spec`).
	 *
	 * NOTE: the hosted route returns this (`RunResultsResponse` in
	 * `platform/routers/v1/runs.py`) but `@pipelex/sdk`'s `RunResults` does not
	 * declare it — it declares the bare-runner `pipe_output` instead. The server
	 * is authoritative, so the field stays; this is the one place the vendored
	 * shape is deliberately WIDER than the SDK.
	 */
	working_memory?: unknown;
	/**
	 * Per-call usage records — token counts by category, computed `cost` in USD,
	 * model id — for LLM and img-gen/extract/search calls alike. `null` whenever
	 * assembly produced no list: it was off, it broke (see
	 * `usage_assembly_error`), or the run was delivered before the artifact
	 * existed. `[]` when assembly ran and no inference happened.
	 */
	tokens_usages?: TokensUsageRecord[] | null;
	/**
	 * Non-null when the runner's usage assembly failed for the run. The ONLY
	 * field that separates "usage broke" from "usage was off" / "pre-artifact
	 * run" — all three leave `tokens_usages` null, so a caller that cares must
	 * branch on this, not on the list.
	 */
	usage_assembly_error?: string | null;
	/**
	 * Present only when the route handed artifacts back by reference, because
	 * inline they would have taken the body past the API Gateway's limit: keyed
	 * by the artifact's name as `?artifacts=` names it, each artifact so handed
	 * back reading `null` in its own field (both `tokens_usages` and
	 * `usage_assembly_error` for the usage envelope, whose stored file holds
	 * both). Server-authoritative (`RunResultsResponse.artifact_links` in
	 * `platform/routers/v1/runs.py`, platform 0.138.0); the node fetches each one
	 * and fills its field in `ResultArtifacts.loadReferencedArtifacts`, then
	 * drops the map from its item.
	 */
	artifact_links?: Record<string, RunArtifactLink>;
}

/** Where a result artifact handed back by reference is fetched: a GET of its stored file, signed for fifteen minutes. */
export interface RunArtifactLink {
	url: string;
	/** ISO 8601 date-time. */
	expires_at: string;
}

/** Default poll backoff when the server sends no `Retry-After` — matches the
 * platform's `_DEGRADE_RETRY_AFTER_SECONDS` (and the SDK's
 * `DEFAULT_DEGRADED_RETRY_SECONDS`). */
export const DEFAULT_DEGRADED_RETRY_SECONDS = 5;

/** Parse the `Retry-After` header (seconds form, which the platform uses).
 * Adapted from the SDK's `parseRetryAfter` for n8n's plain-object headers —
 * n8n/axios lowercases header keys, but tolerate either casing. */
export function parseRetryAfter(headers: IDataObject): number | undefined {
	const raw = headers['retry-after'] ?? headers['Retry-After'];
	if (raw === undefined || raw === null) return undefined;
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

// ── Binary inputs: the upload grant ─────────────────────────────────────────
// Replicated from `pipelex-sdk-js` v0.26.0 (`src/product-models.ts`,
// `src/upload-grant.ts`, `src/upload.ts`), checked against the platform route
// (`pipelex-server/platform/src/pipelex_platform/routers/v1/storage.py`).

/** The scheme of a reference to a file in Pipelex storage. */
export const PIPELEX_STORAGE_SCHEME = 'pipelex-storage://';

/**
 * Body of `POST /v1/upload/grant` — the SDK's `UploadGrantInput`. The file is
 * described, never sent: its bytes go straight to storage with the grant.
 *
 * `content_type` is signed into the grant, so the `PUT` must carry exactly it;
 * the platform accepts printable ASCII only (a header has to carry it). `size`
 * is the exact byte count, and the grant accepts a body of that size and no
 * other; a size over the service's limit is a `413` and nothing is signed.
 */
export interface UploadGrantRequest {
	/** The original filename with its extension; the stored object keeps the extension. */
	filename: string;
	content_type?: string | null;
	size: number;
}

/**
 * Answer of `POST /v1/upload/grant` — the SDK's `UploadGrant`: a presigned,
 * create-only `PUT` for one new object in the caller's organization.
 *
 * **A bearer capability until `expires_at`**: whoever holds it can write that
 * one object, once. The node never logs it and never lets `url` into an error
 * message or an error body.
 */
export interface UploadGrant {
	/** The `pipelex-storage://` reference — it names nothing until the `PUT` has succeeded. */
	uri: string;
	/** Where to `PUT` the file, as the raw request body. */
	url: string;
	/**
	 * The signed headers, sent unchanged: `If-None-Match: *`, the `Content-Type`
	 * when one was declared, and the provenance `x-amz-meta-*` values.
	 * `Content-Length` is signed too but not listed — the body sets it.
	 */
	headers: Record<string, string>;
	/** ISO-8601 UTC instant after which storage refuses the `PUT`. */
	expires_at: string;
	/** The largest file any grant allows, in bytes (the service's upload cap). */
	max_bytes: number;
}

/**
 * The value a binary-fed input takes in the `POST /v1/start` inputs: the
 * canonical content of a `Document`, an `Image` or an `Audio` (and of any
 * concept refining them), in the compact form the SDK's `prepareInputs` writes —
 * no `{ concept, content }` envelope, so the method's declared concept rules.
 *
 * `url` is the storage reference. `filename` and `mime_type` are declared fields
 * of the native contents and carry what n8n knew about the file; `mime_type`
 * is left out when the type is unknown, so the runtime is never told a PDF is
 * `application/octet-stream`.
 */
export interface StoredFileInput {
	url: string;
	filename: string;
	mime_type?: string;
}

/**
 * The largest file the hosted API stores, in bytes: `MAX_UPLOAD_MIB` (50) on the
 * platform, which a grant reports as `max_bytes` and enforces with a `413`. The
 * node checks it from n8n's metadata before it loads a file, so a file it would
 * only see refused is never read into memory. Moving the platform's limit means
 * moving this one too.
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** The type the SDK falls back to when neither n8n nor the extension says one. */
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * The SDK's extension → MIME table (`upload.ts`), for a file n8n typed as
 * unknown, plus the audio formats a recording or a generated speech comes in
 * (`native.Audio`, MTHDS standard 10.0.0), which the node names ahead of the
 * SDK. Within one type, the first extension listed is the one
 * {@link extensionForContentType} gives it.
 */
const EXTENSION_MIME: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml',
	bmp: 'image/bmp',
	tif: 'image/tiff',
	tiff: 'image/tiff',
	heic: 'image/heic',
	pdf: 'application/pdf',
	txt: 'text/plain',
	csv: 'text/csv',
	json: 'application/json',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	m4a: 'audio/mp4',
	aac: 'audio/aac',
	ogg: 'audio/ogg',
	oga: 'audio/ogg',
	opus: 'audio/opus',
	flac: 'audio/flac',
	webm: 'audio/webm',
	weba: 'audio/webm',
	aif: 'audio/aiff',
	aiff: 'audio/aiff',
	amr: 'audio/amr',
	'3gp': 'audio/3gpp',
};

/**
 * Other names of the audio types above, as file sniffers, browsers and phones
 * write them (the runtime names a WAV `audio/x-wav` and a FLAC `audio/x-flac`,
 * an iPhone types its M4A `audio/x-m4a`), each with the extension its file takes.
 * Node-only: they give a name an extension, never a name a type.
 */
const EXTENSION_BY_ALIAS: Record<string, string> = {
	'audio/x-wav': 'wav',
	'audio/wave': 'wav',
	'audio/vnd.wave': 'wav',
	'audio/x-flac': 'flac',
	'audio/x-m4a': 'm4a',
	'audio/m4a': 'm4a',
	'audio/mp3': 'mp3',
	'audio/x-mp3': 'mp3',
	'audio/mpeg3': 'mp3',
	'audio/x-aac': 'aac',
	'audio/x-aiff': 'aiff',
};

/** MIME guess from a filename extension; `application/octet-stream` when unknown. The SDK's `guessContentType`. */
export function guessContentType(filename: string): string {
	const dot = filename.lastIndexOf('.');
	if (dot < 0 || dot === filename.length - 1) return DEFAULT_CONTENT_TYPE;
	const extension = filename.slice(dot + 1).toLowerCase();
	return EXTENSION_MIME[extension] ?? DEFAULT_CONTENT_TYPE;
}

/**
 * The extension the table above gives a MIME type, or `undefined` when it has
 * none — the reverse of {@link guessContentType}, node-only, for a file whose
 * name carries no extension. The first extension listed for a type wins
 * (`image/jpeg` → `jpg`), an audio type's other name gives its file's extension
 * (`audio/x-wav` → `wav`), and parameters after a `;` are ignored.
 */
export function extensionForContentType(contentType: string): string | undefined {
	const essence = contentType.split(';')[0].trim().toLowerCase();
	if (!essence || essence === DEFAULT_CONTENT_TYPE) return undefined;
	return (
		Object.keys(EXTENSION_MIME).find((extension) => EXTENSION_MIME[extension] === essence) ??
		EXTENSION_BY_ALIAS[essence]
	);
}

/**
 * The default time limit on the storage `PUT`, in milliseconds — the SDK's
 * `uploadWithGrant` default: a minute to open the exchange and hear back, plus a
 * second for every started 128 KiB of the file (about 1 Mbit/s), capped at the
 * longest delay a timer honours.
 */
export function uploadTimeoutMs(size: number): number {
	const seconds = Math.ceil(size / (128 * 1024));
	return Math.min(60_000 + seconds * 1_000, 2_147_483_647);
}
