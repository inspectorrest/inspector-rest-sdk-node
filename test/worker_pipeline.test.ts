import { describe, expect, it } from 'vitest';
import { resolve_config } from '../src/config';
import { Rec } from '../src/rec';
import { create_serialize_settings } from '../src/settings';
import { WorkerPipeline } from '../src/worker_pipeline';
import type { ToWorker } from '../src/worker_protocol';

// Without a real worker thread: the main thread's copy behavior (when, with how many records per message).
const make = () => {
	const posted: ToWorker[] = [];
	class FakeWorker {
		on(): void { /* no listeners */ }
		unref(): void { /* none */ }
		ref(): void { /* none */ }
		postMessage( message: ToWorker ): void { posted.push(message); }
		terminate(): Promise<number> { return Promise.resolve(0); }
	}
	const config = resolve_config({ server_key: 'irk_acme_secret123' });
	const pipeline = new WorkerPipeline(
		config, create_serialize_settings(config), { on_dequeue: () => {}, on_capture_stopped: () => {} }, 'worker.js',
		{ Worker: FakeWorker } as never, 'http://127.0.0.1:1', 'instance', Promise.resolve({}), () => {}, () => {},
	);
	const rec = ( id: string, body_length = 100 ): Rec => {
		const r = new Rec(id, performance.now(), 'GET', 'http://x.test/', undefined);
		const a = r.att(1);
		a.has_req = true;
		a.req_headers = { accept: '*/*' };
		a.has_res = true;
		a.status = 200;
		a.res_body = 'x'.repeat(body_length);
		r.size += body_length;
		r.settle('ok', 1, undefined, performance.now());
		return r;
	};
	const copied = (): string[] => posted.flatMap(( m ) => (m.t === 'recs' ? m.recs.map(( r ) => r.id) : []));
	return { pipeline, posted, rec, copied };
};

const busy_wait = ( ms: number ): void => {
	const start = performance.now();
	while(performance.now() - start < ms) { /* hold the event loop */ }
};

describe('WorkerPipeline copy slices', () => {
	it('copies finished records after the grace period, in messages of bounded size', async () => {
		const { pipeline, posted, rec, copied } = make();
		for(let i = 0; i < 1000; i++) pipeline.enqueue(rec(`s${i}`, 300));
		await new Promise(( resolve ) => { setTimeout(resolve, 150); });

		expect(copied()).toHaveLength(1000);
		for(const m of posted) {
			if(m.t !== 'recs') continue;
			expect(m.recs.length).toBeLessThanOrEqual(128);
			if(m.recs.length > 1) expect(m.recs.reduce(( n, r ) => n + r.size, 0)).toBeLessThanOrEqual(256 * 1024);
		}
	});

	it('does not copy a record before its grace period is over', () => {
		const { pipeline, rec, copied } = make();
		pipeline.enqueue(rec('young'));
		expect(copied()).toEqual([]);
	});

	it('copies records that waited too long between the application callbacks, without the timer', async () => {
		const { pipeline, rec, copied } = make();
		for(let i = 0; i < 5; i++) pipeline.enqueue(rec(`old${i}`));
		// The application keeps the event loop busy for a long time: the timer cannot run.
		busy_wait(45);
		pipeline.enqueue(rec('new'));
		expect(copied()).toEqual([]);

		await Promise.resolve();
		expect(copied()).toEqual(['old0', 'old1', 'old2', 'old3', 'old4']);
	});

	it('copies a record bigger than a message on its own', async () => {
		const { pipeline, posted, rec, copied } = make();
		pipeline.enqueue(rec('big', 1_500_000));
		pipeline.enqueue(rec('small'));
		await new Promise(( resolve ) => { setTimeout(resolve, 120); });
		expect(copied()).toEqual(['big', 'small']);
		const first = posted.find(( m ) => m.t === 'recs' && m.recs.some(( r ) => r.id === 'big'));
		expect(first?.t === 'recs' && first.recs.map(( r ) => r.id)).toEqual(['big']);
	});
});
