import axios from 'axios';
import type { AxiosInstance } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import instrument_axios from '../src/adapters/axios';
import { with_labels } from '../src';
import { MODES, use_harness } from './support/harness';
import { sleep } from './support/fake_ingest';
import { Target } from './support/target';

describe.each(MODES)('axios adapter ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });
	let target: Target;
	beforeEach(async () => { target = await new Target().start(); });
	afterEach(async () => { await target.stop(); });

	const setup = ( options: instrument_axios.Options = {}, config = {} ): { client: AxiosInstance; inspector: ReturnType<typeof h.make>; eject: () => void } => {
		const client = axios.create({ baseURL: target.url });
		const inspector = h.make(config);
		const eject = instrument_axios(client, inspector, options);
		return { client, inspector, eject };
	};

	it('records the real request and response of a GET', async () => {
		const { client, inspector } = setup();
		target.handler = ( _req, res ) => { res.writeHead(200, { 'content-type': 'application/json', 'x-answer': '42' }); res.end('{"hello":"world"}'); };
		await client.get('/things', { params: { a: 1, b: ['x', 'y z'] } });
		await inspector.flush();

		const record = h.ingest.records()[0];
		expect(record).toMatchObject({ method: 'GET', outcome: 'ok', in_progress: false });
		expect(record?.url).toBe(`${target.url}/things?a=1&b%5B%5D=x&b%5B%5D=y+z`);
		expect(target.requests[0]?.url).toBe('/things?a=1&b%5B%5D=x&b%5B%5D=y+z');
		const attempt = record?.attempts[0];
		expect(attempt?.request?.headers).toMatchObject({ accept: 'application/json, text/plain, */*' });
		expect(attempt?.response).toMatchObject({ status: 200, headers: { 'x-answer': '42' } });
		expect(attempt?.response?.body).toMatchObject({ encoding: 'utf8', text: '{"hello":"world"}' });
	});

	it('records the headers and body that go on the wire, including auth added by interceptors before AND after instrumentation', async () => {
		const client = axios.create({ baseURL: target.url });
		client.interceptors.request.use(( config ) => { config.headers.set('Authorization', 'Bearer before'); return config; });
		const inspector = h.make();
		instrument_axios(client, inspector);
		client.interceptors.request.use(( config ) => { config.headers.set('X-Late', 'after'); return config; });

		await client.post('/items', { a: 1, text: 'çay' });
		await client.post('/form', new URLSearchParams({ a: '1', b: 'x y' }));
		await inspector.flush();

		const [json, form] = h.ingest.records();
		const json_request = json?.attempts[0]?.request;
		expect(json_request?.headers).toMatchObject({ authorization: 'Bearer before', 'x-late': 'after', 'content-type': 'application/json' });
		expect(json_request?.body?.text).toBe(target.requests[0]?.body.toString());
		expect(json_request?.body?.text).toBe('{"a":1,"text":"çay"}');
		expect(form?.attempts[0]?.request?.body?.text).toBe('a=1&b=x+y');
		expect(form?.attempts[0]?.request?.body?.text).toBe(target.requests[1]?.body.toString());
	});

	it('does not call getUri and builds the same URL as axios', async () => {
		const { client, inspector } = setup();
		const get_uri = vi.spyOn(client, 'getUri');
		const cases: Array<[string, Record<string, unknown> | undefined]> = [
			['/plain', undefined], ['/q?x=1', { y: 2 }], ['sub/path', { s: 'a b&c' }], ['/arr', { ids: [1, 2, 3] }], ['/nested', { filter: { a: 1 } }],
		];
		for(const [url, params] of cases) {
			await client.get(url, { params });
		}
		await inspector.flush();
		const recorded = h.ingest.records().map(( r ) => r.url);
		const expected = cases.map(( [url, params] ) => axios.create({ baseURL: target.url }).getUri({ url, params }));
		expect(recorded).toEqual(expected);
		// Yalnızca iç içe nesne durumu axios'un kendi serializer'ına ihtiyaç duyar.
		expect(get_uri.mock.calls.length).toBe(1);
	});

	it('reports 4xx/5xx as HttpError and settles with error (status_as_error default)', async () => {
		const { client, inspector } = setup();
		target.handler = ( _req, res ) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('missing'); };
		await expect(client.get('/nope')).rejects.toThrow();
		await inspector.flush();

		const record = h.ingest.records()[0];
		expect(record?.outcome).toBe('error');
		expect(record?.attempts[0]?.response).toMatchObject({ status: 404, body: { text: 'missing' } });
		expect(record?.attempts[0]?.error).toMatchObject({ phase: 'http', name: 'AxiosError' });
	});

	it('names accepted 4xx responses HttpError, or settles ok with status_as_error false', async () => {
		const strict = setup();
		target.handler = ( _req, res ) => { res.writeHead(422); res.end('no'); };
		await strict.client.get('/x', { validateStatus: () => true });
		await strict.inspector.flush();
		expect(h.ingest.records()[0]?.attempts[0]?.error).toMatchObject({ phase: 'http', name: 'HttpError', status: 422, message: 'HTTP 422 Unprocessable Entity' });
		expect(h.ingest.records()[0]?.attempts[0]?.error?.stack ?? '').not.toContain('\n    at ');
		expect(h.ingest.records()[0]?.outcome).toBe('error');

		const lax = setup({ status_as_error: false });
		await lax.client.get('/y', { validateStatus: () => true });
		await lax.inspector.flush();
		expect(h.ingest.latest().get(h.ingest.records()[1]?.request_id ?? '')).toMatchObject({ outcome: 'ok' });
		expect(h.ingest.records()[1]?.attempts[0]?.error ?? null).toBeNull();
	});

	it('records network errors and timeouts as phase network with the cause chain', async () => {
		const { client, inspector } = setup();
		target.handler = () => { /* asla yanıt vermez */ };
		await expect(client.get('/hang', { timeout: 100 })).rejects.toThrow();
		const dead = axios.create({ baseURL: 'http://127.0.0.1:1' });
		instrument_axios(dead, inspector);
		await expect(dead.get('/x')).rejects.toThrow();
		await inspector.flush();

		const [timeout, refused] = h.ingest.records();
		expect(timeout?.outcome).toBe('error');
		expect(timeout?.attempts[0]?.error).toMatchObject({ phase: 'network', name: 'AxiosError', code: 'ECONNABORTED' });
		expect(timeout?.attempts[0]?.response ?? null).toBeNull();
		expect(refused?.attempts[0]?.error).toMatchObject({ phase: 'network', code: 'ECONNREFUSED' });
		expect(refused?.attempts[0]?.error?.cause ?? refused?.attempts[0]?.error?.errors).toBeDefined();
	});

	it('labels: adapter options < with_labels context < inspector_labels', async () => {
		const { client, inspector } = setup({ labels: { service: 'billing', kind: 'adapter', who: 'adapter' } });
		await with_labels({ who: 'context', ctx: 'yes' }, () => client.get('/a', { inspector_labels: { op: 'list', who: 'request' } }));
		await client.get('/b');
		await inspector.flush();
		const [a, b] = h.ingest.records();
		expect(a?.labels).toMatchObject({ service: 'billing', kind: 'adapter', who: 'request', ctx: 'yes', op: 'list' });
		expect(b?.labels).toMatchObject({ service: 'billing', who: 'adapter' });
		expect(b?.labels).not.toHaveProperty('ctx');
	});

	it('keeps concurrent requests apart (labels follow the async context)', async () => {
		const { client, inspector } = setup();
		target.handler = ( req, res ) => { setTimeout(() => { res.end(req.url); }, Math.random() * 20); };
		await Promise.all(Array.from({ length: 30 }, ( _, i ) => with_labels({ n: String(i) }, () => client.get(`/c${i}`))));
		await inspector.flush();
		const records = h.ingest.records();
		expect(records).toHaveLength(30);
		for(const record of records) {
			const n = record.url.split('/c')[1];
			expect(record.labels.n).toBe(n);
			expect(record.attempts[0]?.response?.body?.text).toBe(`/c${n}`);
		}
	});

	it('stops reporting after eject() and restores the original adapter', async () => {
		const { client, inspector, eject } = setup();
		await client.get('/one');
		eject();
		await client.get('/two');
		await inspector.flush();
		expect(h.ingest.records().map(( r ) => r.url)).toEqual([`${target.url}/one`]);
		expect(client.defaults.adapter).not.toBeTypeOf('function');
	});

	it('records binary responses as metadata and streams as unreadable', async () => {
		const { client, inspector } = setup();
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
		target.handler = ( _req, res ) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); };
		await client.get('/img', { responseType: 'arraybuffer' });
		const stream = await client.get('/stream', { responseType: 'stream' });
		stream.data.resume();
		await sleep(50);
		await inspector.flush();
		const [img, streamed] = h.ingest.records();
		expect(img?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', binary: true, omitted: 'binary', size: png.length });
		expect(streamed?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', omitted: 'stream' });
	});

	it('works with the default axios export (adapter resolved by axios itself)', async () => {
		const inspector = h.make();
		const eject = instrument_axios(axios, inspector);
		try {
			await axios.get(`${target.url}/default`);
			await inspector.flush();
			expect(h.ingest.records()[0]?.url).toBe(`${target.url}/default`);
		} finally {
			eject();
		}
	});

	it('does not break the request when the observer throws', async () => {
		const client = axios.create({ baseURL: target.url });
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		instrument_axios(client, { on_request: () => { throw new Error('observer bug'); }, on_settled: () => { throw new Error('again'); } });
		const response = await client.get('/ok');
		expect(response.status).toBe(200);
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});
});
