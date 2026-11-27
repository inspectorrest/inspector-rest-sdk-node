import type * as WorkerThreads from 'node:worker_threads';
import type { ResolvedConfig } from './config';
import { LoadBudget } from './load';
import type { ShedLevel } from './load';
import type { Pipeline, PipelineStats, Status } from './pipeline';
import { ByteQueue } from './queue';
import type { Rec } from './rec';
import { run_clock } from './run_clock';
import type { IngestDropped } from './schema';
import type { SerializeSettings } from './serialize';
import { prepare_for_transfer } from './transfer';
import type { FromWorker, SerializableConfig, ToWorker, WorkerState } from './worker_protocol';

export interface WorkerPipelineHooks {
	on_dequeue( rec: Rec ): void;
	on_capture_stopped(): void;
}

// A record settled less than this long ago stays on the main thread, so late events
// (a `domain` error reported right after `settled`) can still be merged into it.
const GRACE_MS = 15;
// A message costs the main thread a fixed amount (building the message, waking the worker) plus
// time proportional to records and bytes; the per-record cost falls as messages grow (~3.6 µs
// per record in an 8-record message, ~1.5 µs with 256, ~3 µs in an application with cold memory).
// A message cannot be split: the bounds below keep it small, and the slice budget is checked between messages.
const MAX_RECS_PER_MESSAGE = 128;
const MAX_BYTES_PER_MESSAGE = 256 * 1024;
// Estimated duration of a message (ms), from values measured inside an application: fixed + object
// graph copy per record + string copy per KB (a 1 MB body ~0.3 ms). Records that do not fit the
// budget left in the slice go to the next slice, so a slice does not overrun its budget by a whole message.
const MESSAGE_MS_FIXED = 0.025;
const MESSAGE_MS_PER_REC = 0.0028;
const MESSAGE_MS_PER_KB = 0.0003;
const WORKER_CPU_SHARE = 0.8;
// Copying to the worker is time-sliced. The first slice of a timer-started drain takes SLICE_MS;
// when records do not keep up (the next slice is needed before the drain ends) every new slice
// grows by SLICE_RAMP_MS, up to MAX_SLICE_MS. The application's share is bounded by the load budget (`max_cpu_share`).
const SLICE_MS = 0.3;
const SLICE_RAMP_MS = 0.1;
const MAX_SLICE_MS = 0.5;
// In a saturated application with long event loop turns (tens of turns per second) the drain runs
// once per turn and cannot keep up; to split the turn, when records are still waiting PUMP_AFTER_MS
// after they became ready the next `enqueue` (a request finished) runs a PUMP_SLICE_MS slice right
// after the current callback, i.e. between the application's callbacks. At least PUMP_GAP_MS between two slices.
const PUMP_AFTER_MS = 2 * GRACE_MS;
const PUMP_GAP_MS = 2;
const PUMP_SLICE_MS = 0.25;

const yield_loop = (): Promise<void> => new Promise(( resolve ) => { setImmediate(resolve); });

const unref = ( timer: unknown ): void => {
	(timer as { unref?: () => void } | undefined)?.unref?.();
};

const EMPTY_STATS: PipelineStats = {
	captured: 0, held_bytes: 0, sent_records: 0, sent_batches: 0, rejected_records: 0,
	dropped: { records: 0, text_bodies: 0, binary_bodies: 0 }, queued_records: 0, in_flight: 0, shed_level: 0, send_failures: 0, max_block_ms: 0, max_block_cpu_ms: 0,
};

/**
 * Pipeline whose batching, serialization, compression and sending run on a worker thread.
 * The main thread only holds finished records for a short grace period and copies them to the
 * worker (structured clone), so the application's event loop never serializes or compresses.
 */
export class WorkerPipeline implements Pipeline {
	status: Status = 'active';

	private readonly worker: WorkerThreads.Worker;
	private readonly outbox = new ByteQueue<Rec>();
	private readonly budget: LoadBudget;
	private remote: WorkerState = { status: 'active', level: 0, busy: false, stats: EMPTY_STATS };
	private pending_drops: IngestDropped = { records: 0, text_bodies: 0, binary_bodies: 0 };
	private captured = 0;
	private post_timer: ReturnType<typeof setTimeout> | undefined;
	private posting: Promise<void> | undefined;
	private next_id = 0;
	private waiters = new Map<number, () => void>();
	private dead = false;
	private level_cache: ShedLevel = 0;
	private max_block_ms = 0;
	private max_block_cpu_ms = 0;
	private pump_scheduled = false;
	private pump_end = 0;

	constructor(
		private readonly config: ResolvedConfig,
		private readonly settings: SerializeSettings,
		private readonly hooks: WorkerPipelineHooks,
		worker_file: string,
		wt: typeof WorkerThreads,
		origin: string,
		instance_id: string,
		identity: Promise<Record<string, string>>,
		private readonly on_failure: ( reason: string, leftovers: Rec[] ) => void,
		private readonly warn: ( message: string ) => void,
	) {
		this.budget = new LoadBudget(config, performance.now());
		// The young generation is kept small: bodies are large, short-lived strings and a large
		// semi-space only turns them into resident memory. The old generation limit leaves room for the
		// queue bound and the batches being built.
		this.worker = new wt.Worker(worker_file, {
			execArgv: [],
			name: 'inspector-rest-sdk',
			resourceLimits: { maxYoungGenerationSizeMb: 8, maxOldGenerationSizeMb: Math.ceil(config.max_queue_bytes / (1024 * 1024)) * 2 + 256 },
		});

		this.worker.on('message', ( message: FromWorker ) => this.on_message(message));
		this.worker.on('error', ( err ) => this.fail(`worker thread failed: ${err.message}`));
		this.worker.on('exit', ( code ) => {
			if(!this.dead && this.status !== 'closed') this.fail(`worker thread exited (${code})`);
		});
		// After the listeners: adding a 'message' listener re-references the port.
		this.worker.unref();

		const { redact_hook: _h, error_details: _e, fetch: _f, ...rest } = config;
		const cfg: SerializableConfig = { ...rest, max_cpu_share: WORKER_CPU_SHARE };
		this.post({ t: 'init', cfg, origin, instance_id });
		void identity.then(( labels ) => this.post({ t: 'identity', labels }));
	}

	// ---- messages --------------------------------------------------------------------

	private post( message: ToWorker ): void {
		if(!this.dead) this.worker.postMessage(message);
	}

	private on_message( message: FromWorker ): void {
		switch(message.t) {
			case 'warn':
				this.warn(message.message);
				return;
			case 'done':
				this.waiters.get(message.id)?.();
				this.waiters.delete(message.id);
				return;
			case 'state': {
				const previous = this.status;
				this.remote = message.state;
				if(this.status !== 'closed') this.status = message.state.status;
				if(previous === 'active' && this.status !== 'active') {
					for(const rec of this.outbox.clear()) this.hooks.on_dequeue(rec);
					this.hooks.on_capture_stopped();
				}
				return;
			}
		}
	}

	private fail( reason: string ): void {
		if(this.dead) return;
		this.dead = true;
		void this.worker.terminate();
		for(const resolve of this.waiters.values()) resolve();
		this.waiters.clear();
		const leftovers = this.outbox.clear();
		this.on_failure(reason, leftovers);
	}

	// ---- pipeline --------------------------------------------------------------------

	held_bytes(): number {
		return this.outbox.bytes + this.remote.stats.held_bytes;
	}

	level(): ShedLevel {
		const local = this.budget.level(performance.now(), this.held_bytes() / this.config.max_queue_bytes);
		this.level_cache = Math.max(local, this.remote.level) as ShedLevel;
		return this.level_cache;
	}

	note_dropped( d: Partial<IngestDropped> ): void {
		this.pending_drops.records += d.records ?? 0;
		this.pending_drops.text_bodies += d.text_bodies ?? 0;
		this.pending_drops.binary_bodies += d.binary_bodies ?? 0;
		this.schedule_post(GRACE_MS);
	}

	adjust_queued( delta: number ): void {
		this.outbox.adjust(delta);
	}

	enqueue( rec: Rec ): void {
		rec.t_queued = performance.now();
		this.outbox.push(rec);
		this.captured++;

		while(this.held_bytes() > this.config.max_queue_bytes) {
			const old = this.outbox.shift();
			if(!old) break;
			this.hooks.on_dequeue(old);
			if(!old.in_progress) this.pending_drops.records++;
		}
		this.schedule_post(GRACE_MS);
		this.maybe_pump(rec.t_queued);
	}

	private maybe_pump( now: number ): void {
		if(this.pump_scheduled || this.dead || now - this.pump_end < PUMP_GAP_MS) return;
		const head = this.outbox.peek();
		if(!head || now - head.t_queued < PUMP_AFTER_MS) return;
		this.pump_scheduled = true;
		queueMicrotask(() => {
			this.pump_scheduled = false;
			if(this.dead || this.status !== 'active') return;
			this.copy_slice(PUMP_SLICE_MS, false);
			this.pump_end = performance.now();
		});
	}

	private schedule_post( delay_ms: number ): void {
		if(this.post_timer !== undefined || this.dead) return;
		this.post_timer = setTimeout(() => {
			this.post_timer = undefined;
			void this.drain_outbox(false);
		}, delay_ms);
		unref(this.post_timer);
	}

	/** Copies the ready records to the worker in slices of bounded size, yielding in between. */
	private drain_outbox( force: boolean ): Promise<void> {
		const previous = this.posting ?? Promise.resolve();
		const next: Promise<void> = previous.then(() => this.run_drain(force)).catch(( err: unknown ) => this.warn(`posting to the worker failed: ${(err as Error)?.message}`)).finally(() => {
			if(this.posting === next) this.posting = undefined;
		});
		this.posting = next;
		return next;
	}

	/** `slices`: number of slices finished in this drain. */
	private slice_budget( slices: number ): number {
		return Math.min(SLICE_MS + SLICE_RAMP_MS * slices, MAX_SLICE_MS);
	}

	private async run_drain( force: boolean ): Promise<void> {
		for(let slices = 0; ; slices++) {
			const state = this.copy_slice(this.slice_budget(slices), force);
			if(state === 'drained') return;
			if(state === 'young') {
				const head = this.outbox.peek();
				if(head) this.schedule_post(GRACE_MS - (performance.now() - head.t_queued));
				return;
			}
			// A few messages per event loop turn, but never a long block.
			await yield_loop();
		}
	}

	/**
	 * Copies ready records to the worker in messages for at most `budget_ms`. `drained`: the queue
	 * is empty (or the worker died), `young`: the rest has not finished its grace period yet, `more`:
	 * ready records are left, the budget ran out.
	 */
	private copy_slice( budget_ms: number, force: boolean ): 'drained' | 'young' | 'more' {
		const slice_start = performance.now();
		const clock_start = run_clock();
		// `max_block_ms` is measured with the wall clock (the application's event loop waits that long even
		// when the operating system does not run the thread); `max_block_cpu_ms` is the thread CPU time of the same slices.
		const finish = ( state: 'drained' | 'young' | 'more' ): typeof state => {
			this.max_block_ms = Math.max(this.max_block_ms, performance.now() - slice_start);
			this.max_block_cpu_ms = Math.max(this.max_block_cpu_ms, run_clock() - clock_start);
			return state;
		};

		// A message went in this slice: the first message goes regardless of the budget (guaranteed progress).
		let posted = false;

		for(;;) {
			if(this.dead) return finish('drained');
			const now = performance.now();
			const recs: Rec[] = [];
			let bytes = 0;
			let deferred = false;
			let estimate_ms = MESSAGE_MS_FIXED;
			const left_ms = budget_ms - (now - slice_start);

			for(let rec = this.outbox.peek(); rec; rec = this.outbox.peek()) {
				if(!force && now - rec.t_queued < GRACE_MS) break;
				if(recs.length >= MAX_RECS_PER_MESSAGE || (bytes > 0 && bytes + rec.size > MAX_BYTES_PER_MESSAGE)) break;
				const cost_ms = MESSAGE_MS_PER_REC + (rec.size / 1024) * MESSAGE_MS_PER_KB;
				if((posted || recs.length > 0) && estimate_ms + cost_ms > left_ms) {
					deferred = true;
					break;
				}
				this.outbox.shift();
				this.hooks.on_dequeue(rec);
				if(rec.superseded) continue;
				prepare_for_transfer(rec, this.settings);
				recs.push(rec);
				bytes += rec.size;
				estimate_ms += cost_ms;
			}

			const drops = this.pending_drops;
			const has_drops = drops.records + drops.text_bodies + drops.binary_bodies > 0;
			if(recs.length > 0 || has_drops) {
				const t0 = performance.now();
				this.post_recs(recs, has_drops ? drops : undefined);
				if(has_drops) this.pending_drops = { records: 0, text_bodies: 0, binary_bodies: 0 };
				this.budget.add_cpu(performance.now() - t0);
				posted = true;
			}

			const head = this.outbox.peek();
			if(!head) return finish('drained');
			if(!force && performance.now() - head.t_queued < GRACE_MS) return finish('young');
			if(deferred || performance.now() - slice_start >= budget_ms) return finish('more');
		}
	}

	private post_recs( recs: Rec[], dropped: Partial<IngestDropped> | undefined ): void {
		try {
			this.post({ t: 'recs', recs, ...(dropped ? { dropped } : {}) });
			return;
		} catch { /* something in the batch cannot be cloned: isolated below */ }

		for(const rec of recs) {
			try {
				this.post({ t: 'recs', recs: [rec] });
			} catch {
				this.pending_drops.records++;
			}
		}
		if(dropped) this.pending_drops = { records: this.pending_drops.records + (dropped.records ?? 0), text_bodies: this.pending_drops.text_bodies + (dropped.text_bodies ?? 0), binary_bodies: this.pending_drops.binary_bodies + (dropped.binary_bodies ?? 0) };
	}

	has_work(): boolean {
		return this.status === 'active' && (this.outbox.length > 0 || this.remote.busy);
	}

	private wait_done( id: number ): Promise<void> {
		return new Promise(( resolve ) => {
			const timer = setTimeout(resolve, this.config.close_timeout_ms + 1000);
			unref(timer);
			this.waiters.set(id, () => { clearTimeout(timer); resolve(); });
		});
	}

	async flush(): Promise<void> {
		if(this.status !== 'active' || this.dead) return;
		await this.drain_outbox(true);
		const id = ++this.next_id;
		this.worker.ref();
		try {
			this.post({ t: 'flush', id });
			await this.wait_done(id);
		} finally {
			if(!this.dead) this.worker.unref();
		}
	}

	async close(): Promise<void> {
		if(this.status === 'closed') return;
		const was_active = this.status === 'active' && !this.dead;
		if(was_active) {
			await this.drain_outbox(true);
			const id = ++this.next_id;
			this.worker.ref();
			this.post({ t: 'close', id });
			await this.wait_done(id);
		}
		this.status = 'closed';
		if(this.post_timer) clearTimeout(this.post_timer);
		this.dead = true;
		await this.worker.terminate();
	}

	stats(): PipelineStats {
		const remote = this.remote.stats;
		return {
			...remote,
			captured: this.captured,
			held_bytes: this.held_bytes(),
			queued_records: remote.queued_records + this.outbox.length,
			dropped: {
				records: remote.dropped.records + this.pending_drops.records,
				text_bodies: remote.dropped.text_bodies + this.pending_drops.text_bodies,
				binary_bodies: remote.dropped.binary_bodies + this.pending_drops.binary_bodies,
			},
			shed_level: this.level_cache,
			max_block_ms: this.max_block_ms,
			max_block_cpu_ms: this.max_block_cpu_ms,
		};
	}
}
