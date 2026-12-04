/**
 * Audio — a recording sent as a method input, and generated audio handed back as binary data.
 *
 * An n8n binary mapped in Binary Inputs is stored and passed as an `Audio` input, typed by its
 * extension when n8n could not tell. Every `Audio` of a completed run's `main_stuff` is resolved
 * through the platform's bulk route, streamed from its signed link and put in the item's binary
 * data, `data` first, with `binary_fields` mapping each field to its path. The pure half (which
 * values are audio, by concept, and the name each file takes) is tested directly; the loading
 * through the node's own operations, the HTTP boundary mocked per URL.
 */

import { Readable } from 'node:stream';

import type { IBinaryData, IDataObject, IExecuteFunctions, IN8nHttpFullResponse } from 'n8n-workflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../nodes/Pipelex/GenericFunctions', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../nodes/Pipelex/GenericFunctions')>();
	return { ...actual, abortableSleep: vi.fn(async () => {}) };
});

import { describeBinaryFile } from '../nodes/Pipelex/GenericFunctions';
import { Pipelex } from '../nodes/Pipelex/Pipelex.node';
import { extensionForContentType, guessContentType } from '../nodes/Pipelex/PipelexApiShapes';
import {
	audioBinaryField,
	describeAudioFile,
	findAudioFiles,
	isAudioNode,
	lacksAudioConcepts,
} from '../nodes/Pipelex/ResultAudio';
import { mainStuffNode, type FormNode } from '../nodes/Pipelex/StoredTexts';
import { storedUploads } from '../nodes/Pipelex/StoredUploads';

const BASE_URL = 'https://api.test';
const RUN_ID = 'run-audio';
const STORE = 'https://store.example';
const SECRET_SIGNATURE = 'X-Amz-Signature=very-secret-signature';
const SCOPE = `pipelex-storage://org/method/${RUN_ID}/generated`;
const RESOLVE_URL = `${BASE_URL}/v1/resolve-storage-url/bulk`;

const SPEECH_BYTES = Buffer.from('ID3 fake generated speech');

function audioUri(name: string): string {
	return `${SCOPE}/${name}`;
}

function audio(uri: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		url: uri,
		mime_type: 'audio/mpeg',
		filename: 'speech.mp3',
		duration_seconds: 3.2,
		source_text: 'Bonjour.',
		...fields,
	};
}

function signedLink(uri: string): string {
	return `${STORE}/${encodeURIComponent(uri)}?${SECRET_SIGNATURE}`;
}

/** A results body: the main stuff, the working memory naming its concept, and an output form. */
function results(concept: string, mainStuff: unknown, outputField?: FormNode): IDataObject {
	return {
		pipeline_run_id: RUN_ID,
		main_stuff: mainStuff,
		working_memory: {
			root: { speech: { concept, content: mainStuff } },
			aliases: { main_stuff: 'speech' },
		},
		output_form:
			outputField === undefined ? {} : { 'my_domain.speak': { field: { ...outputField, name: 'output' } } },
		input_form: {},
	} as IDataObject;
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
	resolved: string[][];
	fetched: RequestOptions[];
	urls: string[];
}

/**
 * The hosted plane, faked: the results route answers `bodies` one per read (the last repeated),
 * the bulk route resolves each reference to a signed link (or answers `refusals[uri]`), and the
 * store streams the bytes `objects` holds for each reference.
 */
function mockBoundary(options: {
	bodies: IDataObject[];
	objects?: Record<string, Buffer>;
	refusals?: Record<string, Record<string, unknown>>;
}): { boundary: Boundary; http: (o: RequestOptions) => Promise<IN8nHttpFullResponse> } {
	const boundary: Boundary = { resolved: [], fetched: [], urls: [] };
	let reads = 0;
	const http = async (o: RequestOptions): Promise<IN8nHttpFullResponse> => {
		boundary.urls.push(o.url);
		if (o.url.startsWith(`${BASE_URL}/v1/runs/${RUN_ID}/results`)) {
			const body = options.bodies[Math.min(reads, options.bodies.length - 1)];
			reads += 1;
			return fullResponse(200, body);
		}
		if (o.url === RESOLVE_URL) {
			const { uris } = o.body as { uris: string[] };
			boundary.resolved.push(uris);
			const items = uris.map(
				(uri) =>
					options.refusals?.[uri] ?? {
						uri,
						url: signedLink(uri),
						expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
						content_type: 'audio/mpeg',
						error: null,
					},
			);
			return fullResponse(200, { items });
		}
		if (o.url.startsWith(STORE)) {
			boundary.fetched.push(o);
			const uri = decodeURIComponent(new URL(o.url).pathname.slice(1));
			const object = options.objects?.[uri];
			if (object === undefined) {
				return fullResponse(404, Readable.from([Buffer.from('<Error><Code>NoSuchKey</Code></Error>')]));
			}
			return fullResponse(200, Readable.from([object]));
		}
		throw new Error(`unexpected request ${o.method ?? 'GET'} ${o.url}`);
	};
	return { boundary, http };
}

/** n8n's `prepareBinaryData`, faked the way n8n-core behaves: a stream read to its end, the name read as a path. */
async function fakePrepareBinaryData(body: Buffer | Readable, filePath?: string, mimeType?: string): Promise<IBinaryData> {
	let bytes: Buffer;
	if (Buffer.isBuffer(body)) {
		bytes = body;
	} else {
		const chunks: Buffer[] = [];
		for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
		bytes = Buffer.concat(chunks);
	}
	const binary: IBinaryData = { data: bytes.toString('base64'), mimeType: mimeType ?? 'text/plain', bytes: bytes.length };
	if (filePath) {
		const slash = filePath.lastIndexOf('/');
		if (slash >= 0) binary.directory = filePath.slice(0, slash);
		binary.fileName = filePath.slice(slash + 1);
	}
	return binary;
}

interface TestBinary {
	data: string;
	mimeType: string;
	fileName?: string;
	fileExtension?: string;
	bytes?: number;
}

function makeContext(opts: {
	operation: string;
	http: (o: RequestOptions) => Promise<IN8nHttpFullResponse>;
	params?: Record<string, unknown>;
	items?: Array<{ json: Record<string, unknown>; binary?: Record<string, TestBinary> }>;
	continueOnFail?: boolean;
}): { ctx: IExecuteFunctions; prepareFn: ReturnType<typeof vi.fn> } {
	const params: Record<string, unknown> = { runId: RUN_ID, maxWaitSeconds: 60, ...(opts.params ?? {}) };
	const items = opts.items ?? [{ json: {} }];
	const binaryOf = (itemIndex: number, name: string): TestBinary => {
		const binary = items[itemIndex]?.binary?.[name];
		if (!binary) throw new Error(`no binary field "${name}" on item ${itemIndex}`);
		return binary;
	};
	const prepareFn = vi.fn(fakePrepareBinaryData);
	const ctx = {
		getInputData: () => items,
		getCredentials: async () => ({ baseUrl: BASE_URL, apiKey: 'secret-token' }),
		getNodeParameter: (name: string, _itemIndex: number, fallback?: unknown) => {
			if (name === 'operation') return opts.operation;
			return name in params ? params[name] : fallback;
		},
		getExecutionId: () => 'exec-1',
		getWorkflowDataProxy: () => ({ $thisRunIndex: 0 }),
		getExecutionCancelSignal: () => undefined,
		continueOnFail: () => opts.continueOnFail ?? false,
		getNode: () => ({ id: 'node-1', name: 'Pipelex', type: 'pipelex', typeVersion: 1 }),
		helpers: {
			httpRequest: vi.fn(opts.http),
			prepareBinaryData: prepareFn,
			assertBinaryData: (itemIndex: number, name: string) => binaryOf(itemIndex, name),
			getBinaryDataBuffer: async (itemIndex: number, name: string) =>
				Buffer.from(binaryOf(itemIndex, name).data, 'base64'),
		},
	} as unknown as IExecuteFunctions;
	return { ctx, prepareFn };
}

async function failureOf(ctx: IExecuteFunctions): Promise<{ message: string; description: string }> {
	try {
		await Pipelex.prototype.execute.call(ctx);
	} catch (error) {
		const failure = error as { message: string; description?: string | null };
		return { message: failure.message, description: failure.description ?? '' };
	}
	throw new Error('the item did not fail');
}

afterEach(() => vi.restoreAllMocks());

// ── Audio types and names ─────────────────────────────────────────────

describe('audio — types and names', () => {
	it('types an audio file by its extension and gives an audio type its extension', () => {
		expect(guessContentType('memo.mp3')).toBe('audio/mpeg');
		expect(guessContentType('memo.M4A')).toBe('audio/mp4');
		expect(guessContentType('memo.wav')).toBe('audio/wav');
		expect(guessContentType('memo.ogg')).toBe('audio/ogg');
		expect(guessContentType('memo.flac')).toBe('audio/flac');
		expect(guessContentType('memo.webm')).toBe('audio/webm');
		expect(extensionForContentType('audio/mpeg')).toBe('mp3');
		expect(extensionForContentType('audio/mp4')).toBe('m4a');
		expect(extensionForContentType('audio/ogg; codecs=opus')).toBe('ogg');
		// The other names sniffers and phones write.
		expect(extensionForContentType('audio/x-wav')).toBe('wav');
		expect(extensionForContentType('audio/x-flac')).toBe('flac');
		expect(extensionForContentType('audio/x-m4a')).toBe('m4a');
	});

	it('stores an extensionless recording under the extension of its type', () => {
		expect(describeBinaryFile({ data: '', mimeType: 'audio/x-m4a', fileName: 'Voice memo' })).toEqual({
			filename: 'Voice memo.m4a',
			contentType: 'audio/x-m4a',
		});
		expect(describeBinaryFile({ data: '', mimeType: 'application/octet-stream', fileName: 'call.mp3' })).toEqual({
			filename: 'call.mp3',
			contentType: 'audio/mpeg',
		});
	});

	it('names a downloaded file after its content, safely, with the extension of its type', () => {
		const site = (content: Record<string, unknown>, url = audioUri('a1/value.mp3')) => ({ segments: [], url, content });
		expect(describeAudioFile(site({ filename: 'speech.mp3', mime_type: 'audio/mpeg' }))).toEqual({
			fileName: 'speech.mp3',
			mimeType: 'audio/mpeg',
		});
		expect(describeAudioFile(site({ title: 'Welcome', mime_type: 'audio/x-wav' }))).toEqual({
			fileName: 'Welcome.wav',
			mimeType: 'audio/x-wav',
		});
		expect(describeAudioFile(site({ filename: '../../etc/greeting.ogg' }))).toEqual({
			fileName: '..-..-etc-greeting.ogg',
			mimeType: 'audio/ogg',
		});
		// A dot inside a title is not an extension: the type's own is still added.
		expect(describeAudioFile(site({ title: 'Episode 1.2', mime_type: 'audio/mpeg' }))).toEqual({
			fileName: 'Episode 1.2.mp3',
			mimeType: 'audio/mpeg',
		});
		expect(describeAudioFile(site({ title: 'Hello Mr.Smith', mime_type: 'audio/x-wav' }))).toEqual({
			fileName: 'Hello Mr.Smith.wav',
			mimeType: 'audio/x-wav',
		});
		expect(describeAudioFile(site({}))).toEqual({ fileName: 'value.mp3', mimeType: 'audio/mpeg' });
		expect(describeAudioFile(site({}, 'data:audio/wav;base64,UklGRg=='))).toEqual({
			fileName: 'audio',
			mimeType: undefined,
		});
	});

	it('numbers the binary fields from n8n’s default', () => {
		expect([0, 1, 2].map(audioBinaryField)).toEqual(['data', 'data_1', 'data_2']);
	});
});

// ── Which values are audio ────────────────────────────────────────────

describe('audio — told by concept', () => {
	it('reads an audio node by its kind or its concept, never a list', () => {
		expect(isAudioNode({ kind: 'audio' })).toBe(true);
		expect(isAudioNode({ kind: 'object', concept_ref: 'my.Recording', refines: ['native.Audio'] })).toBe(true);
		expect(isAudioNode({ kind: 'document', concept_ref: 'native.Document' })).toBe(false);
		expect(isAudioNode({ kind: 'list', concept_ref: 'native.Audio', item: { kind: 'audio' } })).toBe(false);
	});

	it('finds a native Audio main stuff with no form, and every item of a list of them', () => {
		const one = results('native.Audio', audio(audioUri('a1/speech.mp3')));
		expect(findAudioFiles(one.main_stuff, mainStuffNode(one)!).map((site) => site.segments)).toEqual([[]]);
		const many = results('native.Audio', { items: [audio(audioUri('a1')), audio(audioUri('a2'))] });
		expect(findAudioFiles(many.main_stuff, mainStuffNode(many)!).map((site) => site.segments)).toEqual([
			['items', 0],
			['items', 1],
		]);
	});

	it('finds an Audio field of a structured output by its form, and leaves a document of the same shape alone', () => {
		const output: FormNode = {
			kind: 'object',
			concept_ref: 'my.Episode',
			fields: [
				{ kind: 'audio', name: 'voice', concept_ref: 'native.Audio' },
				{ kind: 'document', name: 'script', concept_ref: 'native.Document' },
			],
		};
		const body = results('my.Episode', { voice: audio(audioUri('v')), script: audio(audioUri('s')) }, output);
		expect(findAudioFiles(body.main_stuff, mainStuffNode(body)!).map((site) => site.segments)).toEqual([['voice']]);
	});

	it('cannot tell the audio of a result without a working memory', () => {
		const body = { pipeline_run_id: RUN_ID, main_stuff: audio(audioUri('a1')) } as IDataObject;
		expect(lacksAudioConcepts(body)).toBe(true);
		expect(lacksAudioConcepts({ pipeline_run_id: RUN_ID, main_stuff: { answer: 42 } })).toBe(false);
		expect(lacksAudioConcepts(results('native.Audio', audio(audioUri('a1'))))).toBe(false);
	});

	it('never waits for the concept of an Audio it would not download', () => {
		const passedThrough = { url: 'https://example.com/speech.mp3', mime_type: 'audio/mpeg' };
		expect(lacksAudioConcepts({ pipeline_run_id: RUN_ID, main_stuff: passedThrough })).toBe(false);
		const inline = { url: 'data:audio/wav;base64,UklGRg==', mime_type: 'audio/wav' };
		expect(lacksAudioConcepts({ pipeline_run_id: RUN_ID, main_stuff: inline })).toBe(true);
	});

	it('waits for the concept of an Audio whose type nobody recorded, known by its name or its data: URL', () => {
		const undescribed = (mainStuff: unknown) => lacksAudioConcepts({ pipeline_run_id: RUN_ID, main_stuff: { voice: mainStuff } });
		expect(undescribed({ url: audioUri('a1/memo.m4a') })).toBe(true);
		expect(undescribed({ url: audioUri('a1/value'), filename: 'memo.wav', mime_type: '' })).toBe(true);
		expect(undescribed({ url: 'data:audio/ogg;base64,T2dnUw==' })).toBe(true);
		expect(undescribed({ url: audioUri('a1/scan.png') })).toBe(false);
		expect(undescribed({ url: audioUri('a1/memo.mp3'), mime_type: 'application/pdf' })).toBe(false);
	});
});

// ── An audio input ────────────────────────────────────────────────────

describe('audio — a recording as a method input', () => {
	beforeEach(() => storedUploads.clear());

	it('stores the binary and passes it as the Audio input, typed by its extension', async () => {
		const recording = Buffer.from('fake m4a voice memo');
		const sent: RequestOptions[] = [];
		const grant = {
			uri: 'pipelex-storage://orgs/org-1/assets/memo.m4a',
			url: `${STORE}/orgs/org-1/assets/memo.m4a?${SECRET_SIGNATURE}`,
			headers: { 'If-None-Match': '*', 'Content-Type': 'audio/mp4' },
			expires_at: '2026-12-03T12:05:00Z',
			max_bytes: 52428800,
		};
		const http = async (o: RequestOptions): Promise<IN8nHttpFullResponse> => {
			sent.push(o);
			if (o.url === `${BASE_URL}/v1/upload/grant`) return fullResponse(200, grant);
			if (o.url.startsWith(STORE)) return fullResponse(200, '');
			if (o.url === `${BASE_URL}/v1/start`) return fullResponse(202, { pipeline_run_id: RUN_ID, state: 'STARTED' });
			throw new Error(`unexpected request ${o.url}`);
		};
		const { ctx } = makeContext({
			operation: 'start',
			params: {
				methodId: 'mt_transcribe',
				inputs: '{}',
				binaryInputs: { input: [{ name: 'recording', binaryPropertyName: 'data' }] },
			},
			// n8n could not type the file: the extension decides.
			items: [
				{
					json: {},
					binary: {
						data: {
							data: recording.toString('base64'),
							mimeType: 'application/octet-stream',
							fileName: 'memo.m4a',
							bytes: recording.length,
						},
					},
				},
			],
			http,
		});

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.json.pipeline_run_id).toBe(RUN_ID);
		const grantCall = sent.find((o) => o.url === `${BASE_URL}/v1/upload/grant`);
		expect(grantCall?.body).toEqual({ filename: 'memo.m4a', content_type: 'audio/mp4', size: recording.length });
		const putCall = sent.find((o) => o.url.startsWith(STORE));
		expect((putCall?.body as Buffer).equals(recording)).toBe(true);
		const startCall = sent.find((o) => o.url === `${BASE_URL}/v1/start`);
		expect((startCall?.body as { inputs: unknown }).inputs).toEqual({
			recording: { url: grant.uri, filename: 'memo.m4a', mime_type: 'audio/mp4' },
		});
	});
});

// ── An audio result ───────────────────────────────────────────────────

describe('audio — a result handed back as binary data', () => {
	it('downloads an Audio main stuff into the binary field data, its JSON kept', async () => {
		const uri = audioUri('a1/value.mp3');
		const body = results('native.Audio', audio(uri));
		const { boundary, http } = mockBoundary({ bodies: [body], objects: { [uri]: SPEECH_BYTES } });
		const { ctx, prepareFn } = makeContext({ operation: 'getResult', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.json.status).toBe('COMPLETED');
		expect(item.json.main_stuff).toEqual(audio(uri));
		expect(item.json.binary_fields).toEqual({ data: '$' });
		expect(boundary.resolved).toEqual([[uri]]);
		const data = item.binary?.data as IBinaryData;
		expect(Buffer.from(data.data, 'base64').equals(SPEECH_BYTES)).toBe(true);
		expect(data.fileName).toBe('speech.mp3');
		expect(data.fileExtension).toBe('mp3');
		expect(data.mimeType).toBe('audio/mpeg');
		expect(prepareFn).toHaveBeenCalledWith(expect.any(Readable), 'speech.mp3', 'audio/mpeg');
		// The signed link is read alone: no API key, no redirect, as a stream.
		const [read] = boundary.fetched;
		expect(read.headers?.Authorization).toBeUndefined();
		expect(read.disableFollowRedirect).toBe(true);
		expect(read.encoding).toBe('stream');
	});

	it('downloads every Audio of a list into its own field, on Start & Wait for Result too', async () => {
		const first = audioUri('a1/value.mp3');
		const second = audioUri('a2/value.mp3');
		const body = results('native.Audio', {
			items: [audio(first, { filename: 'intro.mp3' }), audio(second, { filename: 'outro.mp3' })],
		});
		const { boundary, http } = mockBoundary({
			bodies: [body],
			objects: { [first]: Buffer.from('intro'), [second]: Buffer.from('outro') },
		});
		const start = async (o: RequestOptions): Promise<IN8nHttpFullResponse> =>
			o.url === `${BASE_URL}/v1/start` ? fullResponse(202, { pipeline_run_id: RUN_ID, state: 'STARTED' }) : http(o);
		const { ctx } = makeContext({ operation: 'startAndPoll', params: { methodId: 'mt_speak', inputs: '{}' }, http: start });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.json.binary_fields).toEqual({ data: '$.items[0]', data_1: '$.items[1]' });
		expect(Object.keys(item.binary ?? {})).toEqual(['data', 'data_1']);
		expect(Buffer.from((item.binary?.data as IBinaryData).data, 'base64').toString()).toBe('intro');
		expect(Buffer.from((item.binary?.data_1 as IBinaryData).data, 'base64').toString()).toBe('outro');
		expect((item.binary?.data_1 as IBinaryData).fileName).toBe('outro.mp3');
		// One bulk resolve locates every file.
		expect(boundary.resolved).toEqual([[first, second]]);
	});

	it('decodes a data: URL where it is, with no request', async () => {
		const body = results('native.Audio', audio(`data:audio/wav;base64,${Buffer.from('RIFF').toString('base64')}`, { filename: 'beep.wav', mime_type: 'audio/wav' }));
		const { boundary, http } = mockBoundary({ bodies: [body] });
		const { ctx } = makeContext({ operation: 'getResult', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(Buffer.from((item.binary?.data as IBinaryData).data, 'base64').toString()).toBe('RIFF');
		expect(boundary.resolved).toEqual([]);
		expect(boundary.fetched).toEqual([]);
	});

	it('decodes a percent-encoded data: URL byte for byte, escapes that are not UTF-8 included', async () => {
		const body = results('native.Audio', audio('data:audio/mpeg,ID3%FF%FB%00', { filename: 'beep.mp3', mime_type: 'audio/mpeg' }));
		const { http } = mockBoundary({ bodies: [body] });
		const { ctx } = makeContext({ operation: 'getResult', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect([...Buffer.from((item.binary?.data as IBinaryData).data, 'base64')]).toEqual([0x49, 0x44, 0x33, 0xff, 0xfb, 0x00]);
	});

	it('leaves an Audio under another URL as its JSON, reading no host the workflow did not choose', async () => {
		const body = results('native.Audio', audio('https://elsewhere.example/speech.mp3'));
		const { boundary, http } = mockBoundary({ bodies: [body] });
		const { ctx } = makeContext({ operation: 'getResult', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.binary).toBeUndefined();
		expect(item.json.binary_fields).toBeUndefined();
		expect(item.json.main_stuff).toEqual(audio('https://elsewhere.example/speech.mp3'));
		expect(boundary.urls.filter((url) => !url.startsWith(BASE_URL))).toEqual([]);
	});

	it('gives a result without audio no binary data', async () => {
		const { http } = mockBoundary({ bodies: [results('native.Text', { text: 'Hello.' })] });
		const { ctx } = makeContext({ operation: 'getResult', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.binary).toBeUndefined();
		expect(item.json.binary_fields).toBeUndefined();
	});

	it('waits on Poll & Get Result through the window where the working memory is not yet written', async () => {
		const uri = audioUri('a1/value.mp3');
		const described = results('native.Audio', audio(uri));
		const { http } = mockBoundary({
			bodies: [{ ...described, working_memory: null }, described],
			objects: { [uri]: SPEECH_BYTES },
		});
		const { ctx } = makeContext({ operation: 'poll', http });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(item.json.binary_fields).toEqual({ data: '$' });
	});

	it('fails a result that never says which of its values are audio rather than hand it on without its files', async () => {
		const body = { ...results('native.Audio', audio(audioUri('a1'))), working_memory: null };
		const { boundary, http } = mockBoundary({ bodies: [body] });

		const failure = await failureOf(makeContext({ operation: 'getResult', http }).ctx);

		expect(failure.message).toContain('audio files');
		expect(failure.message).toContain(RUN_ID);
		expect(boundary.resolved).toEqual([]);
	});

	it('names the path and the run when the bulk route refuses a reference', async () => {
		const uri = audioUri('gone');
		const body = results('native.Audio', { items: [audio(uri)] });
		const { http } = mockBoundary({
			bodies: [body],
			refusals: { [uri]: { uri, url: null, error: { code: 'not_found', detail: 'No such object' } } },
		});

		const failure = await failureOf(makeContext({ operation: 'getResult', http }).ctx);

		expect(failure.message).toContain('$.items[0]');
		expect(failure.message).toContain('No such object.');
		expect(failure.message).toContain(`pipeline_run_id "${RUN_ID}"`);
		expect(failure.description).toContain('not_found');
	});

	it('reports a file storage no longer holds without the signed link', async () => {
		const uri = audioUri('a1/value.mp3');
		const { http } = mockBoundary({ bodies: [results('native.Audio', audio(uri))] });

		const failure = await failureOf(makeContext({ operation: 'getResult', http }).ctx);

		expect(failure.message).toContain('the audio file at $ in main_stuff could not be downloaded');
		expect(failure.message).toContain("storage no longer holds the file's bytes.");
		expect(failure.message).toContain(RUN_ID);
		// Retrying the item could start a new, paid run: the only advice is to fetch the result again.
		expect(failure.message).not.toMatch(/retry the item|still lists the file/i);
		expect(`${failure.message} ${failure.description}`).not.toContain(SECRET_SIGNATURE);
	});

	it('lands the failure on the item under Continue On Fail', async () => {
		const uri = audioUri('a1/value.mp3');
		const { http } = mockBoundary({ bodies: [results('native.Audio', audio(uri))] });
		const { ctx } = makeContext({ operation: 'getResult', http, continueOnFail: true });

		const [[item]] = await Pipelex.prototype.execute.call(ctx);

		expect(String(item.json.error)).toContain('could not be downloaded');
		expect(item.binary).toBeUndefined();
	});
});
