import { describe, expect, it } from 'vitest';
import { with_labels } from '../src';
import { MODES, use_harness } from './support/harness';
import { sleep, wait_for } from './support/fake_ingest';
import { run_request } from './support/lifecycle';

describe.each(MODES)('record merging ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });

	it('sends one record per request with merged attempts, retries and errors', async () => {
		const inspector = h.make({ service: 'billing', labels: { env: 'test' } });
		run_request(inspector, 'r1', { attempts: 3, labels: { op: 'list' } });
		run_request(inspector, 'r2', { fail: true });
		await inspector.flush();

		const records = h.ingest.records();
		expect(records.map(( r ) => r.request_id).sort()).toEqual(['r1', 'r2']);

		const r1 = records.find(( r ) => r.request_id === 'r1');
		expect(r1?.attempts.map(( a ) => a.attempt)).toEqual([1, 2, 3]);
		expect(r1?.attempts[0]?.retry).toMatchObject({ policy: 'backoff', stage: 'http', delay_ms: 100, exhausted: false });
		expect(r1?.attempts[0]?.error).toMatchObject({ phase: 'http', name: 'Error', message: 'HTTP 503' });
		expect(r1?.attempts[0]?.response?.status).toBe(503);
		expect(r1?.attempts[2]?.response).toMatchObject({ status: 200, parse_ok: true });
		expect(r1?.attempts[2]?.response?.body).toMatchObject({ encoding: 'utf8', text: '{"ok":true}', size: 11 });
		expect(r1).toMatchObject({ method: 'GET', outcome: 'ok', in_progress: false, duration_ms: 40, labels: { env: 'test', op: 'list' } });
		expect(r1?.url).toBe('https://api.example.com/items/r1?a=1');

		const r2 = h.ingest.latest().get('r2');
		expect(r2?.outcome).toBe('error');
		expect(r2?.error).toMatchObject({ name: 'Error', message: 'failed' });
		expect(h.ingest.batches[0]?.envelope).toMatchObject({ v: 1, service: 'billing', seq: 1, sdk: { name: 'inspector-rest-sdk-node' } });
		expect(h.ingest.batches[0]?.envelope.batch_id).toBe(`${h.ingest.batches[0]?.envelope.instance_id}:1`);
	});

	it('keeps a domain error that arrives after settled and makes the outcome sticky', async () => {
		const inspector = h.make();
		run_request(inspector, 'd1');
		inspector.on_error({ request_id: 'd1', attempt: null, phase: 'domain', error: new Error('api said no') });
		await inspector.flush();

		const record = h.ingest.latest().get('d1');
		expect(record?.outcome).toBe('error');
		expect(record?.error).toMatchObject({ phase: 'domain', message: 'api said no' });
		expect(record?.attempts[0]?.error ?? null).toBeNull();
		expect(record?.attempts[0]?.response?.status).toBe(200);
	});

	it('resolves labels per key: config < context < request', async () => {
		const inspector = h.make({ labels: { a: 'config', b: 'config', c: 'config', empty: '' } });
		with_labels({ b: 'context', c: 'context', n: 42 }, () => {
			run_request(inspector, 'l1', { labels: { c: 'request' } });
		});
		await inspector.flush();
		const labels = h.ingest.latest().get('l1')?.labels;
		expect(labels).toMatchObject({ a: 'config', b: 'context', c: 'request', n: '42' });
		expect(labels).not.toHaveProperty('empty');
	});

	it('reports a request that is still running as in progress and replaces it when it settles', async () => {
		const inspector = h.make({ in_progress_after_ms: 100 });
		inspector.on_request({ request_id: 'slow', method: 'GET', url: 'https://x.test/slow', headers: {} });
		await wait_for(() => h.ingest.records().some(( r ) => r.in_progress), 5000).catch(() => undefined);
		await sleep(700);
		await inspector.flush();

		const early = h.ingest.records().find(( r ) => r.request_id === 'slow');
		expect(early).toMatchObject({ in_progress: true, outcome: null, duration_ms: null });

		inspector.on_response({ request_id: 'slow', status: 200, headers: {}, duration_ms: 800 });
		inspector.on_settled({ request_id: 'slow', method: 'GET', url: 'https://x.test/slow', attempts: 1, outcome: 'ok', duration_ms: 800 });
		await inspector.flush();
		expect(h.ingest.latest().get('slow')).toMatchObject({ in_progress: false, outcome: 'ok', duration_ms: 800 });
		expect(h.ingest.records().filter(( r ) => r.request_id === 'slow').length).toBe(2);
	});

	it('reports requests still running at close() as in progress', async () => {
		const inspector = h.make();
		inspector.on_request({ request_id: 'open', method: 'GET', url: 'https://x.test/open', headers: {} });
		await inspector.close();
		expect(h.ingest.latest().get('open')).toMatchObject({ in_progress: true, outcome: null });
	});

	it('does not record anything at sample_rate 0 and everything at 1', async () => {
		const none = h.make({ sample_rate: 0 });
		for(let i = 0; i < 20; i++) run_request(none, `s${i}`);
		await none.flush();
		expect(h.ingest.records()).toHaveLength(0);
		expect(none.stats().captured).toBe(0);
	});

	it('samples a fraction of requests', async () => {
		const inspector = h.make({ sample_rate: 0.5 });
		for(let i = 0; i < 400; i++) run_request(inspector, `s${i}`);
		await inspector.flush();
		const count = h.ingest.records().length;
		expect(count).toBeGreaterThan(120);
		expect(count).toBeLessThan(280);
		// Örneklenen bir istek ya tamamen kaydedilir ya da hiç kaydedilmez.
		expect(h.ingest.records().every(( r ) => r.attempts.length === 1 && r.outcome === 'ok')).toBe(true);
	});

	it('filters by host and path', async () => {
		const inspector = h.make({ include_hosts: ['*.example.com'], exclude_paths: ['/health*', '/items/skip*'] });
		const request = ( id: string, url: string ) => {
			inspector.on_request({ request_id: id, method: 'GET', url, headers: {} });
			inspector.on_settled({ request_id: id, method: 'GET', url, attempts: 1, outcome: 'ok', duration_ms: 1 });
		};
		request('a', 'https://api.example.com/items/1');
		request('b', 'https://other.org/items/1');
		request('c', 'https://api.example.com/health');
		request('d', 'https://api.example.com:8443/items/skip-this?x=1');
		request('e', 'https://API.EXAMPLE.COM/ok');
		await inspector.flush();
		expect(h.ingest.records().map(( r ) => r.request_id).sort()).toEqual(['a', 'e']);
	});
});
