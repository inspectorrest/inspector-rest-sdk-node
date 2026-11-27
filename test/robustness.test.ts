import { describe, expect, it } from 'vitest';
import { MODES, use_harness } from './support/harness';

describe.each(MODES)('robustness ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });

	it('never throws into the caller, whatever the adapter hands over', async () => {
		const inspector = h.make();
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const weird = [
			{ request_id: 'w1', method: 'GET', url: 'https://x.test/', headers: undefined, body: circular },
			{ request_id: 'w2', method: undefined as never, url: undefined as never, headers: null, body: Symbol('x') as never },
			{ request_id: 'w3', method: 'GET', url: 'https://x.test/', headers: { 'x-n': 1, 'x-u': undefined, 'x-a': ['a', 'b'] } as never, body: 12345 as never },
		];
		expect(() => {
			for(const p of weird) {
				inspector.on_request(p);
				inspector.on_response({ request_id: p.request_id, status: 200, headers: undefined, duration_ms: undefined });
				inspector.on_body({ request_id: p.request_id, raw_body: circular as never });
				inspector.on_retry({ request_id: p.request_id, attempt: 1, policy: { fn: () => 1 } });
				inspector.on_error({ request_id: p.request_id, attempt: 1, phase: undefined, error: undefined });
				inspector.on_settled({ request_id: p.request_id, outcome: 'ok' });
			}
			inspector.on_response({ request_id: 'unknown', status: 200 });
			inspector.on_settled({ request_id: 'unknown', outcome: 'ok' });
		}).not.toThrow();

		await inspector.flush();
		const ids = [...h.ingest.latest().keys()].sort();
		expect(ids.length).toBeGreaterThanOrEqual(2);
		expect(ids).toContain('w3');
		expect(h.ingest.latest().get('w3')?.attempts[0]?.request?.headers).toEqual({ 'x-n': '1', 'x-a': ['a', 'b'] });
		expect(h.ingest.latest().get('w3')?.attempts[0]?.retry).toMatchObject({ policy: {} });
	});

	it('handles fetch Headers, URLSearchParams and Blob values', async () => {
		const inspector = h.make();
		inspector.on_request({ request_id: 'h1', method: 'POST', url: 'https://x.test/', headers: new Headers({ 'Content-Type': 'application/x-www-form-urlencoded', 'X-A': '1' }) as never, body: new URLSearchParams({ a: '1' }) });
		inspector.on_response({ request_id: 'h1', status: 200, headers: new Headers({ 'content-type': 'text/plain' }) as never, duration_ms: 1 });
		inspector.on_body({ request_id: 'h1', raw_body: new Blob(['x']) as never });
		inspector.on_settled({ request_id: 'h1', outcome: 'ok', duration_ms: 1 });
		await inspector.flush();
		const attempt = h.ingest.latest().get('h1')?.attempts[0];
		expect(attempt?.request?.headers).toMatchObject({ 'content-type': 'application/x-www-form-urlencoded', 'x-a': '1' });
		expect(attempt?.request?.body?.text).toBe('a=1');
		expect(attempt?.response?.headers).toMatchObject({ 'content-type': 'text/plain' });
		expect(attempt?.response?.body).toMatchObject({ encoding: 'none', omitted: 'stream' });
	});

	it('merges events that arrive out of attempt order and keeps attempts ascending', async () => {
		const inspector = h.make();
		inspector.on_request({ request_id: 'o1', attempt: 2, method: 'GET', url: 'https://x.test/', headers: {} });
		inspector.on_request({ request_id: 'o1', attempt: 1, method: 'GET', url: 'https://x.test/', headers: {} });
		inspector.on_settled({ request_id: 'o1', outcome: 'ok', duration_ms: 1 });
		await inspector.flush();
		expect(h.ingest.latest().get('o1')?.attempts.map(( a ) => a.attempt)).toEqual([1, 2]);
	});

	it('a second settled and later events for a sent record do not duplicate or crash', async () => {
		const inspector = h.make();
		inspector.on_request({ request_id: 'd1', method: 'GET', url: 'https://x.test/', headers: {} });
		inspector.on_settled({ request_id: 'd1', outcome: 'ok', duration_ms: 1 });
		inspector.on_settled({ request_id: 'd1', outcome: 'error', duration_ms: 1 });
		await inspector.flush();
		inspector.on_error({ request_id: 'd1', attempt: 1, phase: 'late', error: new Error('late') });
		await inspector.flush();
		expect(h.ingest.records().filter(( r ) => r.request_id === 'd1')).toHaveLength(1);
		expect(h.ingest.latest().get('d1')?.outcome).toBe('ok');
	});

	it('delivers a mix of tiny records and bodies larger than one message', async () => {
		const inspector = h.make();
		const expected = new Map<string, number>();
		for(let i = 0; i < 400; i++) {
			const size = i % 50 === 0 ? 1_200_000 : i % 7 === 0 ? 150_000 : 300;
			expected.set(`mix${i}`, size);
			inspector.on_request({ request_id: `mix${i}`, method: 'GET', url: 'https://x.test/', headers: {} });
			inspector.on_body({ request_id: `mix${i}`, raw_body: 'y'.repeat(size) });
			inspector.on_settled({ request_id: `mix${i}`, outcome: 'ok', duration_ms: 1 });
		}
		await inspector.flush();
		const latest = h.ingest.latest();
		expect(latest.size).toBe(400);
		for(const [id, size] of expected) expect(latest.get(id)?.attempts[0]?.response?.body?.text?.length).toBe(size);
		expect(inspector.stats().sent_records).toBe(400);
	});

	it('copes with many requests in flight at once', async () => {
		const inspector = h.make();
		for(let i = 0; i < 2000; i++) inspector.on_request({ request_id: `p${i}`, method: 'GET', url: 'https://x.test/', headers: {} });
		expect(inspector.stats().pending_requests).toBe(2000);
		for(let i = 0; i < 2000; i++) inspector.on_settled({ request_id: `p${i}`, outcome: 'ok', duration_ms: 1 });
		await inspector.flush();
		expect(h.ingest.records()).toHaveLength(2000);
		expect(inspector.stats().pending_requests).toBe(0);
	});
});

describe('thread selection', () => {
	const h = use_harness();

	it('uses the main thread when a function option cannot cross threads', async () => {
		const inspector = h.make({ error_details: () => undefined });
		inspector.on_request({ request_id: 't1', method: 'GET', url: 'https://x.test/', headers: {} });
		inspector.on_settled({ request_id: 't1', outcome: 'ok', duration_ms: 1 });
		await inspector.flush();
		// Only the in-thread pipeline measures its own serialization slices.
		expect(inspector.stats().max_block_ms).toBeGreaterThan(0);
	});

	it('reports the longest synchronous stretch it ran on the application thread', async () => {
		const inspector = h.make();
		for(let i = 0; i < 300; i++) {
			inspector.on_request({ request_id: `m${i}`, method: 'GET', url: 'https://x.test/', headers: { a: 'b' } });
			inspector.on_body({ request_id: `m${i}`, raw_body: 'x'.repeat(50_000) });
			inspector.on_settled({ request_id: `m${i}`, outcome: 'ok', duration_ms: 1 });
		}
		await inspector.flush();
		expect(h.ingest.records()).toHaveLength(300);
		const { max_block_ms, max_block_cpu_ms } = inspector.stats();
		expect(max_block_ms).toBeGreaterThan(0);
		expect(max_block_ms).toBeLessThan(25);
		expect(max_block_cpu_ms).toBeGreaterThan(0);
		expect(max_block_cpu_ms).toBeLessThan(25);
	});
});
