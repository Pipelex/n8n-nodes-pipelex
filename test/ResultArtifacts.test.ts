/**
 * Result artifacts handed back by reference — when inline they would take the results body past
 * the API Gateway's limit, the results route answers an artifact's field `null` and hands it back
 * in `artifact_links` as `{ url, expires_at }`, a GET of its stored file signed for fifteen
 * minutes. The node fetches each one it asked for and fills its field before reading the result,
 * unpacking the `tokens_usages` envelope, and fails the item clearly when one cannot be fetched.
 *
 * Tested through the node's own operations, the HTTP boundary mocked per URL.
 */

import { Readable } from 'node:stream';

import type { IDataObject, IExecuteFunctions, IN8nHttpFullResponse } from 'n8n-workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../nodes/Pipelex/GenericFunctions', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../nodes/Pipelex/GenericFunctions')>();
	return { ...actual, abortableSleep: vi.fn(async () => {}) };
});

import { Pipelex } from '../nodes/Pipelex/Pipelex.node';
import { REFERENCED_ARTIFACTS_ITEM_MAX_BYTES } from '../nodes/Pipelex/ResultArtifacts';

const BASE_URL = 'https://api.test';
const RUN_ID = 'run-by-reference';
const RESULTS_URL = `${BASE_URL}/v1/runs/${RUN_ID}/results`;
const STORE = 'https://results.store.example';
const SECRET_SIGNATURE = 'X-Amz-Signature=very-secret-signature';
const TEXT_STORE = 'https://texts.store.example';
const RESOLVE_URL = `${BASE_URL}/v1/resolve-storage-url/bulk`;

function artifactLink(artifact: string): { url: string; expires_at: string } {
	return {
		url: `${STORE}/org/run/${artifact}.json?${SECRET_SIGNATURE}`,
		expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
	};
}

function artifactOfLink(url: string): string {
	return new URL(url).pathname.split('/').pop()!.replace(/\.json$/, '');
}

const WORKING_MEMORY = {
	root: { summary: { concept: 'native.Text', content: { text: 'Short.' } } },
	aliases: { main_stuff: 'summary' },
};
const TOKENS_ENVELOPE = {
	tokens_usages: [{ model: 'claude-x', input_tokens: 10, output_tokens: 20, cost: 0.01 }],
	usage_assembly_error: null,
};

/** A results body whose `referenced` artifacts were handed back by reference: `null` in place, a link each. */
function resultsBody(referenced: string[], overrides: IDataObject = {}): IDataObject {
	const body: IDataObject = {
		pipeline_run_id: RUN_ID,
		pipe_io_contracts: {},
		input_form: {},
		output_form: {},
		main_stuff: { text: 'Short.' },
		working_memory: WORKING_MEMORY,
		tokens_usages: TOKENS_ENVELOPE.tokens_usages,
		usage_assembly_error: null,
		...overrides,
	};
	for (const artifact of referenced) {
		body[artifact] = null;
		if (artifact === 'tokens_usages') body.usage_assembly_error = null;
	}
	if (referenced.length > 0) {
		body.artifact_links = Object.fromEntries(referenced.map((artifact) => [artifact, artifactLink(artifact)]));
	}
	return body;
}

function fullResponse(statusCode: number, body: unknown, headers: Record<string, unknown> = {}): IN8nHttpFullResponse {
	return { statusCode, body, headers } as IN8nHttpFullResponse;
}

type RequestOptions = {
	method?: string;
	url: string;
	headers?: Record<string, unknown>;
	body?: unknown;
	[key: string]: unknown;
};

interface Boundary {
	/** Each request to the results store, in order. */
	fetched: RequestOptions[];
	/** How many times the results route was read. */
	resultReads: number;
	/** Every request's URL, in order. */
	urls: string[];
}

/**
 * Mock the HTTP boundary: the results route answers `body`, and the results store answers each
 * artifact's link with the JSON `files` holds for it, as a stream.
 */
function mockBoundary(options: {
	body: IDataObject;
	files?: Record<string, unknown>;
	raw?: Record<string, string | Buffer>;
	storeStatus?: Record<string, { statusCode: number; body: string }>;
	storeHeaders?: Record<string, Record<string, unknown>>;
	storeError?: Record<string, Error>;
	hang?: string[];
	asBuffer?: boolean;
	texts?: Record<string, string>;
}): { boundary: Boundary; http: (o: RequestOptions) => Promise<IN8nHttpFullResponse> } {
	const boundary: Boundary = { fetched: [], resultReads: 0, urls: [] };
	const http = async (o: RequestOptions): Promise<IN8nHttpFullResponse> => {
		boundary.urls.push(o.url);
		if (o.url === `${BASE_URL}/v1/start`) {
			return fullResponse(202, { pipeline_run_id: RUN_ID, state: 'STARTED' });
		}
		if (o.url.startsWith(RESULTS_URL)) {
			boundary.resultReads += 1;
			return fullResponse(200, structuredClone(options.body));
		}
		if (o.url === RESOLVE_URL) {
			const { uris } = o.body as { uris: string[] };
			return fullResponse(200, {
				items: uris.map((uri) => ({
					uri,
					url: `${TEXT_STORE}/${encodeURIComponent(uri)}`,
					expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
					error: null,
				})),
			});
		}
		if (o.url.startsWith(TEXT_STORE)) {
			const uri = decodeURIComponent(new URL(o.url).pathname.slice(1));
			return fullResponse(200, Readable.from([Buffer.from(options.texts?.[uri] ?? '', 'utf8')]));
		}
		if (o.url.startsWith(STORE)) {
			boundary.fetched.push(o);
			const artifact = artifactOfLink(o.url);
			if (options.hang?.includes(artifact)) {
				const signal = o.abortSignal as AbortSignal | undefined;
				return new Promise<IN8nHttpFullResponse>((_resolve, reject) => {
					const abort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
					if (signal?.aborted) abort();
					signal?.addEventListener('abort', abort, { once: true });
				});
			}
			const error = options.storeError?.[artifact];
			if (error) throw error;
			const status = options.storeStatus?.[artifact];
			if (status) return fullResponse(status.statusCode, Readable.from([Buffer.from(status.body)]));
			const raw = options.raw?.[artifact];
			const file = options.files?.[artifact];
			if (raw === undefined && file === undefined) {
				return fullResponse(404, Readable.from([Buffer.from('<Error><Code>NoSuchKey</Code></Error>')]));
			}
			const bytes = raw === undefined ? Buffer.from(JSON.stringify(file), 'utf8') : Buffer.from(raw);
			return fullResponse(200, options.asBuffer ? bytes : Readable.from([bytes]), options.storeHeaders?.[artifact] ?? {});
		}
		throw new Error(`unexpected request ${o.method ?? 'GET'} ${o.url}`);
	};
	return { boundary, http };
}

function makeContext(opts: {
	operation: string;
	http: (o: RequestOptions) => Promise<IN8nHttpFullResponse>;
	cancelSignal?: AbortSignal;
}): IExecuteFunctions {
	const params: Record<string, unknown> = { runId: RUN_ID, maxWaitSeconds: 60, pipeCode: 'summarize', inputs: '{}' };
	return {
		getInputData: () => [{ json: {} }],
		getCredentials: async () => ({ baseUrl: BASE_URL, apiKey: 'secret-token' }),
		getNodeParameter: (name: string, _itemIndex: number, fallback?: unknown) => {
			if (name === 'operation') return opts.operation;
			return name in params ? params[name] : fallback;
		},
		getExecutionId: () => 'exec-1',
		getWorkflowDataProxy: () => ({ $thisRunIndex: 0 }),
		getExecutionCancelSignal: () => opts.cancelSignal,
		continueOnFail: () => false,
		getNode: () => ({ id: 'node-1', name: 'Pipelex', type: 'pipelex', typeVersion: 1 }),
		helpers: { httpRequest: vi.fn(opts.http) },
	} as unknown as IExecuteFunctions;
}

async function itemOf(http: (o: RequestOptions) => Promise<IN8nHttpFullResponse>, operation = 'getResult'): Promise<IDataObject> {
	const [[item]] = await Pipelex.prototype.execute.call(makeContext({ operation, http }));
	return item.json;
}

/** The error an item fails with, as n8n reports it: its message and its description. */
async function failureOf(
	http: (o: RequestOptions) => Promise<IN8nHttpFullResponse>,
	operation = 'getResult',
): Promise<{ message: string; description: string }> {
	try {
		await Pipelex.prototype.execute.call(makeContext({ operation, http }));
	} catch (error) {
		const failure = error as { message: string; description?: string | null };
		return { message: failure.message, description: failure.description ?? '' };
	}
	throw new Error('the item did not fail');
}

afterEach(() => vi.restoreAllMocks());

describe('result artifacts handed back by reference — fetched and put in place', () => {
	it('fills a referenced working_memory from its link and drops artifact_links from the item', async () => {
		const { boundary, http } = mockBoundary({
			body: resultsBody(['working_memory']),
			files: { working_memory: WORKING_MEMORY },
		});
		const item = await itemOf(http);
		expect(item.status).toBe('COMPLETED');
		expect(item.working_memory).toEqual(WORKING_MEMORY);
		expect(item).not.toHaveProperty('artifact_links');
		expect(boundary.fetched).toHaveLength(1);
		expect(JSON.stringify(item)).not.toContain(SECRET_SIGNATURE);
	});

	it('reads the stored file with a plain GET: no Pipelex authorization sent to storage, no redirect followed', async () => {
		const { boundary, http } = mockBoundary({
			body: resultsBody(['working_memory']),
			files: { working_memory: WORKING_MEMORY },
		});
		await itemOf(http);
		const [request] = boundary.fetched;
		expect(request.method).toBe('GET');
		expect(request.url).toBe(artifactLink('working_memory').url);
		expect(request.headers?.Authorization ?? request.headers?.authorization).toBeUndefined();
		expect(request.disableFollowRedirect).toBe(true);
	});

	it('completes a run whose main_stuff was handed back by reference, rather than waiting for it as mid-write', async () => {
		const mainStuff = { items: [{ text: 'a' }, { text: 'b' }] };
		const { boundary, http } = mockBoundary({
			body: resultsBody(['main_stuff']),
			files: { main_stuff: mainStuff },
		});
		const item = await itemOf(http, 'poll');
		expect(item.status).toBe('COMPLETED');
		expect(item.main_stuff).toEqual(mainStuff);
		expect(boundary.resultReads).toBe(1);
	});

	it('keeps an empty main_stuff fetched by reference as the completed output it is', async () => {
		const { http } = mockBoundary({ body: resultsBody(['main_stuff']), files: { main_stuff: [] } });
		const item = await itemOf(http);
		expect(item.status).toBe('COMPLETED');
		expect(item.main_stuff).toEqual([]);
	});

	it('unpacks the tokens_usages envelope onto tokens_usages and usage_assembly_error', async () => {
		const envelope = { tokens_usages: null, usage_assembly_error: 'usage assembly broke' };
		const { http } = mockBoundary({ body: resultsBody(['tokens_usages']), files: { tokens_usages: envelope } });
		const item = await itemOf(http);
		expect(item.tokens_usages).toBeNull();
		expect(item.usage_assembly_error).toBe('usage assembly broke');

		const full = mockBoundary({ body: resultsBody(['tokens_usages']), files: { tokens_usages: TOKENS_ENVELOPE } });
		const fullItem = await itemOf(full.http);
		expect(fullItem.tokens_usages).toEqual(TOKENS_ENVELOPE.tokens_usages);
		expect(fullItem.usage_assembly_error).toBeNull();
	});

	it('fetches several referenced artifacts, and reads a body n8n hands back as bytes', async () => {
		const outputForm = { 'my_domain.summarize': { field: { kind: 'prose', name: 'output' } } };
		const { boundary, http } = mockBoundary({
			body: resultsBody(['working_memory', 'output_form', 'tokens_usages']),
			files: { working_memory: WORKING_MEMORY, output_form: outputForm, tokens_usages: TOKENS_ENVELOPE },
			asBuffer: true,
		});
		const item = await itemOf(http);
		expect(item.working_memory).toEqual(WORKING_MEMORY);
		expect(item.output_form).toEqual(outputForm);
		expect(item.tokens_usages).toEqual(TOKENS_ENVELOPE.tokens_usages);
		expect(boundary.fetched.map((request) => artifactOfLink(request.url)).sort()).toEqual([
			'output_form',
			'tokens_usages',
			'working_memory',
		]);
	});

	it('loads the stored texts of main_stuff by the concept a referenced working_memory names', async () => {
		const uri = `pipelex-storage://org/method/${RUN_ID}/generated/abc/value.md`;
		const reference = { url: uri, size: 64, mime_type: 'text/markdown', preview: 'The start…' };
		const memory = {
			root: { summary: { concept: 'native.Markdown', content: reference } },
			aliases: { main_stuff: 'summary' },
		};
		const { http } = mockBoundary({
			body: resultsBody(['working_memory'], { main_stuff: reference }),
			files: { working_memory: memory },
			texts: { [uri]: '# The whole long text' },
		});
		const item = await itemOf(http, 'poll');
		expect(item.status).toBe('COMPLETED');
		expect(item.main_stuff).toEqual({ text: '# The whole long text' });
	});

	it('also fetches on Start & Wait for Result', async () => {
		const { http } = mockBoundary({ body: resultsBody(['working_memory']), files: { working_memory: WORKING_MEMORY } });
		const item = await itemOf(http, 'startAndPoll');
		expect(item.working_memory).toEqual(WORKING_MEMORY);
		expect(item).not.toHaveProperty('artifact_links');
	});

	it('makes no storage request for a body without artifact_links', async () => {
		const { boundary, http } = mockBoundary({ body: resultsBody([]) });
		const item = await itemOf(http);
		expect(item.working_memory).toEqual(WORKING_MEMORY);
		expect(boundary.fetched).toHaveLength(0);
	});

	it('hands a body that is not a JSON object on to the completed-run check rather than throwing', async () => {
		const { boundary, http } = mockBoundary({ body: {} });
		const httpOf = async (o: RequestOptions): Promise<IN8nHttpFullResponse> =>
			o.url.startsWith(RESULTS_URL) ? fullResponse(200, '<html>Not the API</html>') : http(o);
		const item = await itemOf(httpOf);
		expect(item.status).toBe('RUNNING');
		expect(boundary.fetched).toHaveLength(0);
	});

	it('fetches nothing for a result still being written, and drops its links', async () => {
		const body = resultsBody(['working_memory'], { main_stuff: null });
		const { boundary, http } = mockBoundary({ body, files: { working_memory: WORKING_MEMORY } });
		const item = await itemOf(http);
		expect(item.status).toBe('RUNNING');
		expect(boundary.fetched).toHaveLength(0);
		expect(JSON.stringify(item)).not.toContain(SECRET_SIGNATURE);
	});

	it('drops a link to an artifact the node did not ask for, unread', async () => {
		const body = resultsBody([]);
		body.artifact_links = { graph_spec: artifactLink('graph_spec') };
		const { boundary, http } = mockBoundary({ body });
		const item = await itemOf(http);
		expect(item).not.toHaveProperty('artifact_links');
		expect(boundary.fetched).toHaveLength(0);
	});
});

describe('result artifacts handed back by reference — a fetch that fails fails the item clearly', () => {
	it('says the artifact was handed back by reference and could not be fetched, without polling again', async () => {
		const { boundary, http } = mockBoundary({ body: resultsBody(['working_memory']) });
		const failure = await failureOf(http, 'poll');
		expect(failure.message).toContain('working_memory was handed back by reference');
		expect(failure.message).toContain('could not fetch it');
		expect(failure.message).toContain('storage no longer holds it (404 NoSuchKey)');
		expect(failure.message).toContain(`pipeline_run_id "${RUN_ID}"`);
		expect(failure.description).toContain('Reason: not_found');
		expect(`${failure.message} ${failure.description}`).not.toContain(SECRET_SIGNATURE);
		expect(boundary.resultReads).toBe(1);
	});

	it('fails a main_stuff that cannot be fetched rather than reporting the result as still being written', async () => {
		const { boundary, http } = mockBoundary({
			body: resultsBody(['main_stuff']),
			storeStatus: { main_stuff: { statusCode: 403, body: '<Error><Code>AccessDenied</Code></Error>' } },
		});
		const failure = await failureOf(http);
		expect(failure.message).toContain('main_stuff was handed back by reference');
		expect(failure.message).toContain('storage refused the signed link (403 AccessDenied)');
		expect(boundary.resultReads).toBe(1);
	});

	it('names storage by its origin alone when it cannot be reached', async () => {
		const { http } = mockBoundary({
			body: resultsBody(['working_memory']),
			storeError: { working_memory: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) },
		});
		const failure = await failureOf(http);
		expect(failure.message).toContain(`storage at ${STORE} could not be reached`);
		expect(failure.description).toContain('Reason: network');
		expect(`${failure.message} ${failure.description}`).not.toContain(SECRET_SIGNATURE);
	});

	it('refuses a stored file that is not JSON', async () => {
		const { http } = mockBoundary({ body: resultsBody(['working_memory']), raw: { working_memory: '{"root":' } });
		const failure = await failureOf(http);
		expect(failure.message).toContain('its stored file is not JSON');
		expect(failure.description).toContain('Reason: not_json');
	});

	it('refuses a link entry that holds no http(s) link, before anything is fetched', async () => {
		const body = resultsBody(['working_memory']);
		body.artifact_links = { working_memory: { url: 'file:///etc/passwd', expires_at: 'soon' } };
		const { boundary, http } = mockBoundary({ body });
		const failure = await failureOf(http);
		expect(failure.message).toContain('its entry in artifact_links holds no http(s) link');
		expect(failure.description).toContain('Reason: malformed_link');
		expect(boundary.fetched).toHaveLength(0);
	});

	it('refuses an artifact_links that is not an object of links', async () => {
		const body = resultsBody([]);
		body.artifact_links = 'nope';
		const { http } = mockBoundary({ body });
		const failure = await failureOf(http);
		expect(failure.message).toContain('artifact_links is not an object of links');
	});

	it('refuses a file whose declared length crosses the item cap, before reading it', async () => {
		const { http } = mockBoundary({
			body: resultsBody(['working_memory']),
			files: { working_memory: WORKING_MEMORY },
			storeHeaders: { working_memory: { 'content-length': String(REFERENCED_ARTIFACTS_ITEM_MAX_BYTES + 1) } },
		});
		const failure = await failureOf(http);
		expect(failure.description).toContain('Reason: item_too_large');
	});

	it('stops the other reads in flight once one fails, and fails with the first failure', async () => {
		const { http } = mockBoundary({
			body: resultsBody(['working_memory', 'main_stuff']),
			hang: ['working_memory'],
		});
		const failure = await failureOf(http);
		expect(failure.message).toContain('main_stuff was handed back by reference');
		expect(failure.description).toContain('Reason: not_found');
	});
});
