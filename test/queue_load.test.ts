import { describe, expect, it, vi } from 'vitest';
import { LoadBudget } from '../src/load';
import { ByteQueue } from '../src/queue';
import { create_url_filter, resolve_config, split_url } from '../src/config';
import { org_slug_from_key, resolve_origin } from '../src/key';
import { MODES, use_harness } from './support/harness';
import { run_request } from './support/lifecycle';

describe('ByteQueue', () => {
	it('keeps FIFO order and byte accounting', () => {
		const queue = new ByteQueue<{ size: number; id: number }>();
		for(let i = 0; i < 5000; i++) queue.push({ size: 10, id: i });
		expect(queue.length).toBe(5000);
		expect(queue.bytes).toBe(50_000);
		for(let i = 0; i < 4000; i++) expect(queue.shift()?.id).toBe(i);
		expect(queue.length).toBe(1000);
		expect(queue.bytes).toBe(10_000);
		queue.adjust(-5);
		expect(queue.bytes).toBe(9995);
		expect(queue.peek()?.id).toBe(4000);
		expect(queue.clear()).toHaveLength(1000);
		expect(queue.bytes).toBe(0);
		expect(queue.shift()).toBeUndefined();
	});
});

describe('LoadBudget', () => {
	const settings = { max_cpu_share: 0.1, max_bytes_per_second: 1_000_000 };

	it('stays at level 0 under budget', () => {
		const budget = new LoadBudget(settings, 0);
		budget.add_cpu(5);
		expect(budget.level(300, 0.1)).toBe(0);
	});

	it('sheds binary, then text bodies, then records as the CPU share stays high', () => {
		const budget = new LoadBudget(settings, 0);
		let now = 0;
		const level_at_share = ( share: number ) => {
			now += 250;
			budget.add_cpu(250 * share);
			return budget.level(now, 0);
		};
		expect(level_at_share(0.05)).toBe(0);
		// Tek bir patlama sayılmaz: bir seviye için eşiğin üstünde art arda iki pencere gerekir.
		expect(level_at_share(0.5)).toBe(0);
		expect(level_at_share(0.05)).toBe(0);
		level_at_share(0.08);
		expect(level_at_share(0.08)).toBe(1);
		level_at_share(0.12);
		expect(level_at_share(0.12)).toBe(2);
		level_at_share(0.2);
		expect(level_at_share(0.2)).toBe(3);
		// Sakin bir pencere shedding'i bitirir (histerezisle, çağrı başına bir seviye).
		expect(level_at_share(0)).toBe(0);
	});

	it('reacts to bandwidth and never sheds records because of a full queue alone', () => {
		const budget = new LoadBudget(settings, 0);
		budget.add_wire_bytes(500_000);
		budget.level(250, 0);
		budget.add_wire_bytes(500_000);
		expect(budget.level(500, 0)).toBeGreaterThanOrEqual(2);
		const full = new LoadBudget(settings, 0);
		expect(full.level(10, 1)).toBe(2);
	});
});

describe.each(MODES)('load budget ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });

	it('sheds text bodies when the queue fills up, keeps the records and reports the count', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inspector = h.make({ max_queue_bytes: 2 * 1024 * 1024, failure_threshold: 1, circuit_open_ms: 60_000, flush_interval_ms: 60_000 });
		h.ingest.responder = ( batch ) => (batch.envelope.records.length > 0 && inspector.stats().state === 'active' && down ? { destroy: true } : undefined);
		let down = true;
		const body = 'b'.repeat(200_000);
		for(let i = 0; i < 60; i++) {
			run_request(inspector, `l${i}`, { body });
			if(i % 10 === 0) await new Promise(( resolve ) => { setTimeout(resolve, 70); });
		}
		await new Promise(( resolve ) => { setTimeout(resolve, 300); });
		expect(inspector.stats().shed_level).toBeGreaterThanOrEqual(2);
		expect(inspector.stats().held_bytes).toBeLessThanOrEqual(2 * 1024 * 1024 + 300_000);

		down = false;
		await inspector.close();
		const records = [...h.ingest.latest().values()];
		const text_dropped = h.ingest.batches.reduce(( n, b ) => n + b.envelope.dropped.text_bodies, 0);
		expect(text_dropped).toBeGreaterThan(10);
		const omitted = records.filter(( r ) => r.attempts[0]?.response?.body?.omitted === 'load');
		expect(omitted.length).toBeGreaterThanOrEqual(text_dropped - 1);
		expect(omitted[0]?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', omitted: 'load' });
		warn.mockRestore();
	}, 20_000);
});

describe('config helpers', () => {
	it('derives the ingest origin from the key', () => {
		expect(org_slug_from_key('irk_acme-co_s3cret_with_underscores')).toBe('acme-co');
		expect(org_slug_from_key('irk_UPPER_x')).toBeUndefined();
		expect(org_slug_from_key('nope')).toBeUndefined();
		expect(resolve_origin('irk_acme_x')).toBe('https://acme.api.inspector.rest');
		expect(resolve_origin('irk_acme_x', 'http://localhost:3200/ignored/path')).toBe('http://localhost:3200');
		expect(resolve_origin('garbage')).toBeUndefined();
	});

	it('splits URLs without allocating URL objects', () => {
		expect(split_url('https://user:pw@Api.Example.com:8443/a/b?x=1#h')).toEqual({ host: 'api.example.com', path: '/a/b' });
		expect(split_url('http://host')).toEqual({ host: 'host', path: '/' });
		expect(split_url('http://host?x=1')).toEqual({ host: 'host', path: '/' });
		expect(split_url('/relative/path?x')).toEqual({ host: '', path: '/relative/path' });
	});

	it('builds host and path filters with wildcards, or none', () => {
		expect(create_url_filter(resolve_config({}))).toBeUndefined();
		const filter = create_url_filter(resolve_config({ include_hosts: ['*.example.com', 'api.test'], exclude_paths: ['/internal/*'] }));
		expect(filter?.test('https://a.example.com/x')).toBe(true);
		expect(filter?.test('https://api.test/x')).toBe(true);
		expect(filter?.test('https://example.org/x')).toBe(false);
		expect(filter?.test('https://a.example.com/internal/x')).toBe(false);
	});

	it('applies defaults and clamps invalid values', () => {
		const cfg = resolve_config({ sample_rate: 7, capture_body: 'bogus' as never, batch_bytes: -1, max_in_flight: 0 });
		expect(cfg).toMatchObject({ sample_rate: 1, capture_body: 'always', batch_bytes: 1024 * 1024, max_in_flight: 4, max_queue_bytes: 64 * 1024 * 1024, capture_binary: false, in_progress_after_ms: 2000, flush_interval_ms: 1000 });
		expect(resolve_config({ sample_rate: -1 }).sample_rate).toBe(0);
	});
});
