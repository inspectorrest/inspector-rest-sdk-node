import { describe, expect, it, vi } from 'vitest';
import { sleep, wait_for } from './support/fake_ingest';
import { MODES, use_harness } from './support/harness';
import { run_request } from './support/lifecycle';

const ids = ( records: Array<{ request_id: string }> ): string[] => records.map(( r ) => r.request_id).sort();

describe.each(MODES)('transport ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });

	it('batches by size and sends several batches concurrently with unique batch ids', async () => {
		const inspector = h.make({ batch_bytes: 64 * 1024, max_in_flight: 3, flush_interval_ms: 5000 });
		h.ingest.responder = () => ({ delay_ms: 80 });
		const big = 'x'.repeat(20_000);
		for(let i = 0; i < 60; i++) run_request(inspector, `r${i}`, { body: big });
		await inspector.flush();

		expect(h.ingest.records()).toHaveLength(60);
		expect(h.ingest.batches.length).toBeGreaterThan(5);
		const batch_ids = h.ingest.batches.map(( b ) => b.envelope.batch_id);
		expect(new Set(batch_ids).size).toBe(batch_ids.length);
		expect(h.ingest.batches.every(( b ) => b.json_bytes < 200_000)).toBe(true);
		expect(inspector.stats().sent_records).toBe(60);
	});

	it('sends a partial batch after flush_interval_ms', async () => {
		const inspector = h.make({ flush_interval_ms: 150 });
		run_request(inspector, 'timer');
		expect(h.ingest.records()).toHaveLength(0);
		await wait_for(() => h.ingest.records().length === 1);
		expect(h.ingest.records()[0]?.request_id).toBe('timer');
		await wait_for(() => inspector.stats().sent_batches >= 1);
	});

	it('uses zstd (or gzip) compression and accepts uncompressed batches when configured', async () => {
		const compressed = h.make();
		run_request(compressed, 'c1');
		await compressed.flush();
		expect(['zstd', 'gzip']).toContain(h.ingest.batches[0]?.headers['content-encoding']);

		const plain = h.make({ compression: 'none' });
		run_request(plain, 'c2');
		await plain.flush();
		expect(h.ingest.batches[1]?.headers['content-encoding']).toBeUndefined();
		expect(ids(h.ingest.records())).toEqual(['c1', 'c2']);
	});

	it('falls back to gzip when the server rejects zstd (415)', async () => {
		const inspector = h.make({ compression: 'zstd' });
		h.ingest.responder = ( batch ) => (batch.headers['content-encoding'] === 'zstd' ? { status: 415, body: { error: { code: 'unsupported_encoding', message: 'no' } } } : undefined);
		run_request(inspector, 'z1');
		await inspector.flush();
		await wait_for(() => h.ingest.records().length === 1);
		expect(h.ingest.batches[0]?.headers['content-encoding']).toBe('gzip');
	});

	it('splits a batch the server rejects as too large (413) and resends the halves', async () => {
		const inspector = h.make({ batch_bytes: 4 * 1024 * 1024, flush_interval_ms: 5000 });
		h.ingest.responder = ( batch ) => (batch.envelope.records.length > 12 ? { status: 413 } : undefined);
		const body = 'y'.repeat(6000);
		for(let i = 0; i < 100; i++) run_request(inspector, `big${i}`, { body });
		await inspector.flush();
		await wait_for(() => h.ingest.records().length === 100, 8000);

		expect(ids(h.ingest.records())).toEqual(ids(Array.from({ length: 100 }, ( _, i ) => ({ request_id: `big${i}` }))));
		expect(h.ingest.rejected.every(( r ) => r.status === 413)).toBe(true);
		expect(h.ingest.rejected.length).toBeGreaterThan(0);
		expect(h.ingest.batches.every(( b ) => b.envelope.records.length <= 12)).toBe(true);
		const batch_ids = h.ingest.batches.map(( b ) => b.envelope.batch_id);
		expect(new Set(batch_ids).size).toBe(batch_ids.length);
	});

	it('keeps data on 503 and resends the same batch_id after Retry-After', async () => {
		const inspector = h.make({ failure_threshold: 10 });
		let failures = 2;
		h.ingest.responder = () => (failures-- > 0 ? { status: 503, headers: { 'retry-after': '1' }, body: { error: { code: 'disk_full', message: 'full' } } } : undefined);
		run_request(inspector, 'keep');
		await inspector.flush();
		expect(h.ingest.records()).toHaveLength(0);
		const first_id = h.ingest.rejected[0]?.batch.envelope.batch_id;

		await wait_for(() => h.ingest.records().length === 1, 10_000);
		expect(h.ingest.batches[0]?.envelope.batch_id).toBe(first_id);
		expect(h.ingest.rejected.length).toBe(2);
		expect(inspector.stats().dropped.records).toBe(0);
	}, 15_000);

	it('retries after network failures and delivers everything once the server is back', async () => {
		const inspector = h.make({ failure_threshold: 100 });
		let broken = true;
		h.ingest.responder = () => (broken ? { destroy: true } : undefined);
		for(let i = 0; i < 5; i++) run_request(inspector, `n${i}`);
		await inspector.flush();
		expect(h.ingest.records()).toHaveLength(0);
		expect(inspector.stats().send_failures).toBeGreaterThan(0);

		broken = false;
		await wait_for(() => h.ingest.records().length === 5, 10_000);
		expect(ids(h.ingest.records())).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
	}, 15_000);

	it('drops permanently rejected batches (400) and reports them as dropped', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		let reject = true;
		h.ingest.responder = () => (reject ? { status: 400, body: { error: { code: 'invalid', message: 'bad' } } } : undefined);
		run_request(inspector, 'bad1');
		await inspector.flush();
		await wait_for(() => inspector.stats().dropped.records >= 1);

		reject = false;
		run_request(inspector, 'good1');
		await inspector.flush();
		const last = h.ingest.batches[h.ingest.batches.length - 1];
		expect(ids(h.ingest.records())).toEqual(['good1']);
		expect(last?.envelope.dropped.records).toBe(1);
		warn.mockRestore();
	});

	it('disables itself on 401, warns once and stops sending', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		h.ingest.responder = () => ({ status: 401, body: { error: { code: 'invalid_key', message: 'no' } } });
		run_request(inspector, 'a1');
		await inspector.flush();
		await wait_for(() => inspector.stats().state === 'disabled');

		const before = h.ingest.requests;
		for(let i = 0; i < 10; i++) run_request(inspector, `after${i}`);
		await inspector.flush();
		await sleep(200);
		expect(h.ingest.requests).toBe(before);
		expect(inspector.stats().captured).toBe(1);
		expect(warn.mock.calls.filter(( c ) => String(c[0]).includes('401'))).toHaveLength(1);
		warn.mockRestore();
	});

	it('stops capturing on quota_exceeded and probes with an empty batch after Retry-After', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		let quota = true;
		h.ingest.responder = ( batch ) => (quota ? { status: 429, headers: { 'retry-after': '1' }, body: { error: { code: 'quota_exceeded', message: 'limit' } } } : undefined) ?? (batch ? undefined : undefined);
		run_request(inspector, 'q1');
		await inspector.flush();
		await wait_for(() => inspector.stats().state === 'quota_exceeded');

		// While paused nothing is recorded or serialized.
		const captured = inspector.stats().captured;
		for(let i = 0; i < 20; i++) run_request(inspector, `paused${i}`);
		expect(inspector.stats().captured).toBe(captured);
		expect(inspector.stats().queued_records).toBe(0);

		// The probe is an empty batch; the server keeps answering 429 for a while.
		await wait_for(() => h.ingest.rejected.some(( r ) => r.batch.envelope.records.length === 0), 5000);
		expect(h.ingest.records()).toHaveLength(0);

		quota = false;
		await wait_for(() => inspector.stats().state === 'active', 8000);
		expect(h.ingest.batches.some(( b ) => b.envelope.records.length === 0)).toBe(true);

		run_request(inspector, 'resumed');
		await inspector.flush();
		expect(ids(h.ingest.records())).toEqual(['resumed']);
		warn.mockRestore();
	}, 20_000);

	it('stops capturing on organization_suspended (403) and probes with an empty batch after Retry-After', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		let suspended = true;
		h.ingest.responder = () => (suspended ? { status: 403, headers: { 'retry-after': '1' }, body: { error: { code: 'organization_suspended', message: 'suspended' } } } : undefined);
		run_request(inspector, 's1');
		await inspector.flush();
		await wait_for(() => inspector.stats().state === 'quota_exceeded');

		const captured = inspector.stats().captured;
		for(let i = 0; i < 20; i++) run_request(inspector, `paused${i}`);
		expect(inspector.stats().captured).toBe(captured);
		expect(inspector.stats().queued_records).toBe(0);

		await wait_for(() => h.ingest.rejected.some(( r ) => r.batch.envelope.records.length === 0), 5000);
		expect(h.ingest.records()).toHaveLength(0);

		suspended = false;
		await wait_for(() => inspector.stats().state === 'active', 8000);
		run_request(inspector, 'resumed');
		await inspector.flush();
		expect(ids(h.ingest.records())).toEqual(['resumed']);
		warn.mockRestore();
	}, 20_000);

	it('uses the default 60 s pause when organization_suspended has no Retry-After', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		h.ingest.responder = () => ({ status: 403, body: { error: { code: 'organization_suspended', message: 'suspended' } } });
		run_request(inspector, 's2');
		await inspector.flush();
		await wait_for(() => inspector.stats().state === 'quota_exceeded');
		const requests = h.ingest.requests;
		await sleep(1500);
		expect(h.ingest.requests).toBe(requests);
		warn.mockRestore();
	});

	it('drops the batch on a 403 without the suspension code', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		h.ingest.responder = () => ({ status: 403, body: { error: { code: 'forbidden', message: 'no' } } });
		run_request(inspector, 'f1');
		await inspector.flush();
		await sleep(200);
		expect(inspector.stats().state).toBe('active');
		expect(h.ingest.records()).toHaveLength(0);
		warn.mockRestore();
	});

	it('treats a 429 without the quota code as a rate limit and retries', async () => {
		const inspector = h.make({ failure_threshold: 10 });
		let limited = true;
		h.ingest.responder = () => {
			if(!limited) return undefined;
			limited = false;
			return { status: 429, headers: { 'retry-after': '1' } };
		};
		run_request(inspector, 'rl');
		await inspector.flush();
		expect(inspector.stats().state).toBe('active');
		await wait_for(() => h.ingest.records().length === 1, 8000);
	}, 12_000);

	it('close() waits for batches that are in flight', async () => {
		const inspector = h.make({ batch_bytes: 16 * 1024, flush_interval_ms: 5000 });
		h.ingest.responder = () => ({ delay_ms: 300 });
		for(let i = 0; i < 40; i++) run_request(inspector, `c${i}`, { body: 'z'.repeat(5000) });
		const started = Date.now();
		await inspector.close();
		expect(Date.now() - started).toBeGreaterThanOrEqual(250);
		expect(h.ingest.records()).toHaveLength(40);
	});

	it('close() gives up after close_timeout_ms when the server hangs', async () => {
		const inspector = h.make({ close_timeout_ms: 300, timeout_ms: 30_000 });
		h.ingest.responder = () => ({ delay_ms: 5000 });
		run_request(inspector, 'hang');
		const started = Date.now();
		await inspector.close();
		expect(Date.now() - started).toBeLessThan(2500);
		expect(inspector.stats().state).toBe('closed');
	});

	it('ignores events after close()', async () => {
		const inspector = h.make();
		await inspector.close();
		run_request(inspector, 'late');
		await inspector.flush();
		expect(h.ingest.records()).toHaveLength(0);
	});

	it('counts rejected records returned by the server', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make();
		h.ingest.responder = () => ({ body: { accepted: 1, rejected: [{ index: 1, reason: 'invalid record' }] } });
		run_request(inspector, 'ok1');
		run_request(inspector, 'bad1');
		await inspector.flush();
		expect(inspector.stats().rejected_records).toBe(1);
		warn.mockRestore();
	});

	it('does nothing without a usable key', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { create_inspector } = await import('../src');
		const missing = create_inspector({});
		const malformed = create_inspector({ server_key: 'not-a-key' });
		run_request(missing, 'x');
		run_request(malformed, 'y');
		await missing.close();
		await malformed.close();
		expect(warn).toHaveBeenCalledTimes(2);
		warn.mockRestore();
	});
});

describe('byte-bounded queue', () => {
	const h = use_harness({ worker_thread: false });

	it('drops the oldest records beyond max_queue_bytes and reports the count with the next batch', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make({ max_queue_bytes: 256 * 1024, failure_threshold: 1, circuit_open_ms: 60_000, flush_interval_ms: 60_000 });
		// The server is unreachable: nothing goes out, everything piles up in the queue.
		let down = true;
		h.ingest.responder = () => (down ? { destroy: true } : undefined);
		const body = 'q'.repeat(1000);
		for(let i = 0; i < 1000; i++) run_request(inspector, `o${i}`, { body });
		const stats = inspector.stats();
		expect(stats.held_bytes).toBeLessThanOrEqual(256 * 1024);
		expect(stats.dropped.records).toBeGreaterThan(500);
		const dropped = stats.dropped.records;

		down = false;
		await inspector.close();
		const reported = h.ingest.batches.reduce(( n, b ) => n + b.envelope.dropped.records, 0);
		expect(reported).toBe(dropped);
		// The newest records survive.
		expect(h.ingest.records().map(( r ) => r.request_id)).toContain('o999');
		expect(h.ingest.records().map(( r ) => r.request_id)).not.toContain('o0');
		expect(h.ingest.records().length + dropped).toBe(1000);
		warn.mockRestore();
	});
});
