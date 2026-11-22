import type { Batch, Chunk, EnvelopeInfo } from './batch';
import { assemble, ChunkBuilder, compress_bufs, split_chunks } from './batch';
import type { Compressor } from './compress';
import { gzip_compressor, select_compressor } from './compress';
import type { ResolvedConfig } from './config';
import { SDK_NAME, SDK_VERSION } from './config';
import { LoadBudget } from './load';
import type { ShedLevel } from './load';
import type { Pipeline, PipelineStats, Status } from './pipeline';
import { ByteQueue } from './queue';
import type { Rec } from './rec';
import { run_clock } from './run_clock';
import { runtime_description } from './runtime';
import { INGEST_PATH, KEY_HEADER, ORGANIZATION_SUSPENDED_CODE, QUOTA_EXCEEDED_CODE } from './schema';
import type { IngestDropped, IngestResponse } from './schema';
import type { SerializeSettings } from './serialize';
import { create_state, serialize_record } from './serialize';

export interface TransportHooks {
	/** Bir kayıt kuyruktan çıktı (serileştirildi, evict edildi ya da çöpe atıldı). */
	on_dequeue( rec: Rec ): void;
	/** Yakalama durdu (kota, 401): süren istekler unutulur. */
	on_capture_stopped(): void;
	/** Durum değişti (başka bir thread'e de bildirilir). */
	on_status?( status: Status ): void;
}

// Bir event loop diliminde serileştirme işi yaklaşık bu kadar ms'yi aşmaz.
const SLICE_MS = 0.8;
// Sonuçlanan kayıt kuyrukta en az bu kadar kalır; böylece geç gelen olaylar (örneğin `settled`'dan
// hemen sonra bildirilen bir `domain` hatası) ona hâlâ birleştirilebilir.
const GRACE_MS = 50;
const CHUNK_TARGET = 64 * 1024;
const MIN_BATCH_BYTES = 64 * 1024;
const QUOTA_RETRY_MS = 60_000;

const yield_loop: () => Promise<void> = typeof setImmediate === 'function'
	? () => new Promise(( resolve ) => { setImmediate(resolve); })
	: () => new Promise(( resolve ) => { setTimeout(resolve, 0); });

const now_perf = (): number => performance.now();

const parse_retry_after = ( value: string | null | undefined ): number | undefined => {
	if(!value) return undefined;
	const seconds = Number(value);
	if(Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
	const date = Date.parse(value);
	return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};

const unref = ( timer: unknown ): void => {
	(timer as { unref?: () => void } | undefined)?.unref?.();
};

interface SendResult {
	kind: 'ok' | 'retry' | 'split' | 'drop' | 'quota' | 'unauthorized' | 'encoding';
	status?: number;
	delay_ms?: number;
	detail?: string;
	/** Why capturing pauses (`quota` results). */
	reason?: string;
}

export class Transport implements Pipeline {
	private current_status: Status = 'active';
	readonly queue = new ByteQueue<Rec>();
	readonly budget: LoadBudget;

	private readonly url: string;
	private readonly fetch_impl: typeof fetch;
	private compressor: Compressor;
	private readonly info: EnvelopeInfo;
	private readonly ser_state;
	private batch_bytes: number;

	private seq = 0;
	private dropped = { records: 0, text_bodies: 0, binary_bodies: 0 };
	private retry_list: Batch[] = [];
	private serialized_bytes = 0;
	private n_in_flight = 0;
	private readonly in_flight = new Set<Promise<void>>();
	private readonly abort = new AbortController();

	private consecutive_failures = 0;
	private next_send_at = 0;
	private force = false;
	private closing = false;
	private pump_p: Promise<void> | undefined;
	private repump = false;
	private immediate_pending = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private timer_due = 0;
	private probe_timer: ReturnType<typeof setTimeout> | undefined;
	private warned = new Map<string, number>();
	private identity_ready = false;
	private level_cache: ShedLevel = 0;

	get status(): Status {
		return this.current_status;
	}

	set status( value: Status ) {
		if(this.current_status === value) return;
		this.current_status = value;
		this.hooks.on_status?.(value);
	}

	// sayaçlar
	sent_records = 0;
	sent_batches = 0;
	rejected_records = 0;
	send_failures = 0;
	captured = 0;
	max_block_ms = 0;
	max_block_cpu_ms = 0;

	constructor(
		private readonly config: ResolvedConfig,
		origin: string,
		private readonly identity: Promise<Record<string, string>>,
		private readonly settings: SerializeSettings,
		private readonly hooks: TransportHooks,
		instance_id: string,
	) {
		this.url = origin + INGEST_PATH;
		this.fetch_impl = config.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
		this.compressor = select_compressor(config.compression);
		this.batch_bytes = config.batch_bytes;
		this.info = {
			sdk: { name: SDK_NAME, version: SDK_VERSION, runtime: runtime_description() },
			service: config.service,
			instance_id,
		};
		this.ser_state = create_state(settings);
		this.budget = new LoadBudget(config, now_perf());
	}

	// ---- yakalama tarafı -------------------------------------------------------------

	held_bytes(): number {
		return this.queue.bytes + this.serialized_bytes;
	}

	/** Yeni kayıtlar için shed seviyesi (0..3). Ucuz: tembel örneklenir. */
	level(): ShedLevel {
		this.level_cache = this.budget.level(now_perf(), this.held_bytes() / this.config.max_queue_bytes);
		return this.level_cache;
	}

	note_dropped( d: Partial<IngestDropped> ): void {
		this.dropped.records += d.records ?? 0;
		this.dropped.text_bodies += d.text_bodies ?? 0;
		this.dropped.binary_bodies += d.binary_bodies ?? 0;
	}

	adjust_queued( delta: number ): void {
		this.queue.adjust(delta);
	}

	enqueue( rec: Rec ): void {
		rec.t_queued = now_perf();
		this.queue.push(rec);
		this.captured++;

		while(this.held_bytes() > this.config.max_queue_bytes && this.evict_oldest());

		this.schedule();
	}

	/** Tutulan en eski veriyi atar; atacak bir şey kalmadıysa false döner. */
	private evict_oldest(): boolean {
		const old = this.retry_list.shift();
		if(old) {
			this.dispose(old);
			this.add_dropped({ records: old.record_count, text_bodies: 0, binary_bodies: 0 });
			return true;
		}
		const rec = this.queue.shift();
		if(!rec) return false;
		this.hooks.on_dequeue(rec);
		if(!rec.in_progress) this.dropped.records++;
		return true;
	}

	private add_dropped( d: IngestDropped ): void {
		this.dropped.records += d.records;
		this.dropped.text_bodies += d.text_bodies;
		this.dropped.binary_bodies += d.binary_bodies;
	}

	private schedule(): void {
		if(this.status !== 'active') return;
		if(this.queue.bytes >= this.batch_bytes) {
			if(!this.immediate_pending) {
				this.immediate_pending = true;
				// Çağıranın stack'inde değil: ilk batch işi mevcut I/O callback'inden sonra başlar.
				setImmediate(() => {
					this.immediate_pending = false;
					void this.pump();
				});
			}
			return;
		}
		if(this.timer === undefined) this.arm(this.config.flush_interval_ms);
	}

	private arm( delay_ms: number ): void {
		const due = Date.now() + delay_ms;
		if(this.timer !== undefined) {
			if(this.timer_due <= due) return;
			clearTimeout(this.timer);
		}
		this.timer_due = due;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.pump();
		}, Math.max(1, delay_ms));
		unref(this.timer);
	}

	// ---- pump ------------------------------------------------------------------------

	pump(): Promise<void> {
		if(this.pump_p) {
			this.repump = true;
			return this.pump_p;
		}
		const run = async () => {
			await null; // asla senkron bitmez: önce `pump_p` atanmalı
			try {
				do {
					this.repump = false;
					await this.pump_once();
				} while(this.repump);
			} catch (err) {
				this.warn_limited('pump', `unexpected error: ${(err as Error)?.message}`);
			} finally {
				this.pump_p = undefined;
			}
		};
		this.pump_p = run();
		return this.pump_p;
	}

	private async pump_once(): Promise<void> {
		for(;;) {
			if(this.status !== 'active') return;
			if(this.n_in_flight >= this.config.max_in_flight) return;

			const now = Date.now();

			const retry = this.take_retry(now);
			if(retry) {
				this.start_send(retry);
				continue;
			}
			if(!this.closing && now < this.next_send_at) {
				this.arm(this.next_send_at - now);
				return;
			}

			const head = this.queue.peek();
			if(!head) {
				const next_retry = this.retry_list[0];
				if(next_retry && !this.closing) this.arm(Math.max(1, next_retry.ready_at - now));
				return;
			}

			if(!this.force) {
				const age = now_perf() - head.t_queued;
				if(age < GRACE_MS) {
					this.arm(GRACE_MS - age);
					return;
				}
				if(this.queue.bytes < this.batch_bytes && age < this.config.flush_interval_ms) {
					this.arm(this.config.flush_interval_ms - age);
					return;
				}
			}

			const batch = await this.build_batch();
			if(batch) this.start_send(batch);
		}
	}

	private take_retry( now: number ): Batch | undefined {
		const first = this.retry_list[0];
		if(!first) return undefined;
		if(!this.closing && first.ready_at > now) return undefined;
		return this.retry_list.shift();
	}

	// ---- batch oluşturma ---------------------------------------------------------------

	private async build_batch(): Promise<Batch | undefined> {
		if(!this.identity_ready) {
			const labels = await this.identity;
			this.settings.base_labels = { ...labels, ...this.settings.base_labels };
			this.identity_ready = true;
		}

		const st = this.ser_state;
		this.level();
		const chunks: Chunk[] = [];
		let current = new ChunkBuilder();
		let total = 0;
		let records = 0;
		let slice_start = now_perf();
		let clock_start = run_clock();

		const tick = async (): Promise<void> => {
			const t = now_perf();
			if(t - slice_start < SLICE_MS) return;
			this.budget.add_cpu(t - slice_start);
			this.note_block(t - slice_start, run_clock() - clock_start);
			await yield_loop();
			slice_start = now_perf();
			clock_start = run_clock();
		};

		while(this.queue.length > 0 && total < this.batch_bytes && this.status !== 'disabled') {
			const rec = this.queue.shift() as Rec;
			this.hooks.on_dequeue(rec);
			if(rec.superseded) continue;

			st.shed_level = this.level_cache;

			let out;
			try {
				out = serialize_record(rec, st);
			} catch (err) {
				this.warn_limited('serialize', `record skipped, serialization failed: ${(err as Error)?.message}`);
				this.dropped.records++;
				continue;
			}
			if(!out) continue;

			this.dropped.text_bodies += out.dropped_text;
			this.dropped.binary_bodies += out.dropped_binary;

			const before = current.bytes;
			if(current.count > 0) current.add_string(',');
			for(const seg of out.segs) {
				if(typeof seg === 'string') current.add_string(seg);
				else await current.add_big(seg, tick);
			}
			current.finish_record(out.parts);
			records++;
			current.flush_pending();
			total += current.bytes - before;

			if(current.bytes >= CHUNK_TARGET) {
				chunks.push(current.build());
				current = new ChunkBuilder();
			}
			await tick();
		}
		if(current.count > 0) chunks.push(current.build());
		this.budget.add_cpu(now_perf() - slice_start);
		this.note_block(now_perf() - slice_start, run_clock() - clock_start);

		if(records === 0 && chunks.length === 0) return undefined;

		const batch = this.new_batch(chunks, records, { ...this.dropped });
		this.dropped = { records: 0, text_bodies: 0, binary_bodies: 0 };
		return batch;
	}

	/** Biten bir serileştirme diliminin duvar saati ve CPU süresi. */
	private note_block( wall_ms: number, cpu_ms: number ): void {
		this.max_block_ms = Math.max(this.max_block_ms, wall_ms);
		this.max_block_cpu_ms = Math.max(this.max_block_cpu_ms, cpu_ms);
	}

	private new_batch( chunks: Chunk[], records: number, dropped: IngestDropped ): Batch {
		const seq = ++this.seq;
		const bytes = chunks.reduce(( n, c ) => n + c.bytes, 0);
		this.serialized_bytes += bytes;
		return {
			seq, batch_id: `${this.info.instance_id}:${seq}`, dropped, chunks, record_count: records,
			bytes, failures: 0, ready_at: 0,
		};
	}

	private dispose( batch: Batch ): void {
		this.serialized_bytes -= batch.bytes;
	}

	// ---- gönderme --------------------------------------------------------------------

	private start_send( batch: Batch ): void {
		this.n_in_flight++;
		const p: Promise<void> = this.send_batch(batch)
			.catch(( err: unknown ) => this.warn_limited('send', `unexpected error: ${(err as Error)?.message}`))
			.finally(() => {
				this.n_in_flight--;
				this.in_flight.delete(p);
				void this.pump();
			});
		this.in_flight.add(p);
	}

	private async send_batch( batch: Batch ): Promise<void> {
		const result = await this.transmit(batch);
		this.handle_result(batch, result);
	}

	private async transmit( batch: Batch ): Promise<SendResult> {
		let body: Uint8Array;
		let content_type: string;
		try {
			const assembled = assemble(batch, this.info, Date.now());
			content_type = assembled.content_type;
			body = await compress_bufs(assembled.bufs, this.compressor);
		} catch (err) {
			return { kind: 'drop', detail: `encoding failed: ${(err as Error)?.message}` };
		}

		const headers: Record<string, string> = {
			[KEY_HEADER]: this.config.server_key,
			'content-type': content_type,
			accept: 'application/json',
			'user-agent': `${SDK_NAME}/${SDK_VERSION}`,
		};
		if(this.compressor.codec !== 'none') headers['content-encoding'] = this.compressor.codec;

		try {
			const timeout = AbortSignal.timeout(this.config.timeout_ms);
			const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, this.abort.signal]) : timeout;
			const res = await this.fetch_impl(this.url, { method: 'POST', headers, body: body as BodyInit, signal });
			let text = '';
			try {
				text = await res.text();
			} catch { /* gövde okunamıyor: durum karar verir */ }
			this.budget.add_wire_bytes(body.byteLength);
			return this.classify(res.status, res.headers.get('retry-after'), text);
		} catch (err) {
			return { kind: 'retry', detail: (err as Error)?.message ?? String(err) };
		}
	}

	private classify( status: number, retry_after: string | null, text: string ): SendResult {
		const delay_ms = parse_retry_after(retry_after);
		if(status >= 200 && status < 300) return { kind: 'ok', status, detail: text };
		if(status === 401) return { kind: 'unauthorized', status };
		if(status === 413) return { kind: 'split', status };
		if(status === 415 && this.compressor.codec === 'zstd') return { kind: 'encoding', status };
		if(status === 429 || status === 403) {
			let code: unknown;
			try {
				code = (JSON.parse(text) as { error?: { code?: unknown } })?.error?.code;
			} catch { /* JSON değil */ }
			if(status === 429 && code === QUOTA_EXCEEDED_CODE) return { kind: 'quota', status, delay_ms: delay_ms ?? QUOTA_RETRY_MS, reason: 'monthly request limit reached' };
			if(status === 403 && code === ORGANIZATION_SUSPENDED_CODE) return { kind: 'quota', status, delay_ms: delay_ms ?? QUOTA_RETRY_MS, reason: 'organization suspended' };
			if(status === 429) return { kind: 'retry', status, ...(delay_ms === undefined ? {} : { delay_ms }), detail: 'rate limited' };
		}
		if(status === 408 || status >= 500) return { kind: 'retry', status, ...(delay_ms === undefined ? {} : { delay_ms }) };
		return { kind: 'drop', status, detail: text.slice(0, 200) };
	}

	private handle_result( batch: Batch, result: SendResult ): void {
		const paused_but_relevant = this.status === 'quota_exceeded' && (result.kind === 'unauthorized' || result.kind === 'quota');
		if(this.status !== 'active' && !paused_but_relevant) {
			this.dispose(batch);
			return;
		}

		switch(result.kind) {
			case 'ok':
				this.on_success(batch, result.detail ?? '');
				return;
			case 'unauthorized':
				this.dispose(batch);
				this.disable('the ingest key was rejected (401): inspector disabled. Check `server_key`.');
				return;
			case 'quota':
				this.dispose(batch);
				this.enter_quota(result.delay_ms ?? QUOTA_RETRY_MS, result.reason);
				return;
			case 'split':
				this.on_too_large(batch);
				return;
			case 'encoding':
				this.compressor = gzip_compressor();
				batch.ready_at = 0;
				this.retry_list.unshift(batch);
				return;
			case 'drop':
				this.dispose(batch);
				this.add_dropped({ ...batch.dropped, records: batch.dropped.records + batch.record_count });
				this.warn_limited('drop', `batch of ${batch.record_count} records dropped${result.status ? ` (HTTP ${result.status})` : ''}: ${result.detail ?? ''}`);
				return;
			case 'retry':
				this.on_failure(batch, result);
				return;
		}
	}

	private on_success( batch: Batch, text: string ): void {
		this.dispose(batch);
		this.sent_batches++;
		this.sent_records += batch.record_count;
		this.consecutive_failures = 0;
		this.next_send_at = 0;
		if(this.warned.delete('down')) console.warn('[inspector] ingest reachable again, sending resumed');

		if(text.length > 2) {
			try {
				const res = JSON.parse(text) as Partial<IngestResponse>;
				const rejected = Array.isArray(res.rejected) ? res.rejected.length : 0;
				if(rejected > 0) {
					this.rejected_records += rejected;
					const first = res.rejected?.[0];
					this.warn_limited('rejected', `${rejected} record(s) rejected by the server${first ? ` (first: ${first.reason})` : ''}`);
				}
			} catch { /* yanıt gövdesi yalnızca bilgi amaçlı */ }
		}
	}

	private on_too_large( batch: Batch ): void {
		this.dispose(batch);
		this.batch_bytes = Math.max(MIN_BATCH_BYTES, Math.floor(batch.bytes / 2));
		const halves = split_chunks(batch.chunks);
		if(!halves) {
			this.add_dropped({ ...batch.dropped, records: batch.dropped.records + batch.record_count });
			this.warn_limited('413', `a batch of ${batch.record_count} record(s) / ${batch.bytes} bytes was rejected as too large and cannot be split further; dropped`);
			return;
		}

		const [left, right] = halves;
		const count = ( chunks: Chunk[] ) => chunks.reduce(( n, c ) => n + c.count, 0);
		const first = this.new_batch(left, count(left), batch.dropped);
		const second = this.new_batch(right, count(right), { records: 0, text_bodies: 0, binary_bodies: 0 });
		this.retry_list.unshift(first, second);
	}

	private on_failure( batch: Batch, result: SendResult ): void {
		this.send_failures++;
		if(this.closing) {
			this.dispose(batch);
			return;
		}

		this.consecutive_failures++;
		batch.failures++;
		const backoff = Math.min(30_000, 500 * 2 ** Math.min(10, this.consecutive_failures - 1)) * (0.5 + Math.random() * 0.5);
		let delay = Math.max(result.delay_ms ?? 0, backoff);
		if(this.consecutive_failures >= this.config.failure_threshold) {
			delay = Math.max(delay, this.config.circuit_open_ms);
			if(!this.warned.has('down')) {
				this.warned.set('down', Date.now());
				console.warn(`[inspector] ingest unreachable (${result.detail ?? `HTTP ${result.status}`}); retrying in ${Math.round(delay / 1000)}s, requests are not affected`);
			}
		}
		this.next_send_at = Date.now() + delay;
		batch.ready_at = this.next_send_at;

		// Retry batch'leri sıra numarasına göre sıralı tutulur.
		let at = this.retry_list.length;
		while(at > 0 && (this.retry_list[at - 1] as Batch).seq > batch.seq) at--;
		this.retry_list.splice(at, 0, batch);
		while(this.held_bytes() > this.config.max_queue_bytes && this.evict_oldest());
		this.arm(delay);
	}

	// ---- durum geçişleri -------------------------------------------------------------

	private stop_capturing(): void {
		for(const rec of this.queue.clear()) this.hooks.on_dequeue(rec);
		for(const batch of this.retry_list) this.dispose(batch);
		this.retry_list = [];
		this.hooks.on_capture_stopped();
	}

	private disable( reason: string ): void {
		if(this.status === 'disabled') return;
		this.status = 'disabled';
		console.warn(`[inspector] ${reason}`);
		this.stop_capturing();
		this.clear_timers();
	}

	private enter_quota( delay_ms: number, reason = 'monthly request limit reached' ): void {
		if(this.status === 'active') {
			this.status = 'quota_exceeded';
			console.warn(`[inspector] ${reason}: capturing paused, probing for it to lift`);
			this.stop_capturing();
		}
		if(this.status !== 'quota_exceeded') return;

		if(this.probe_timer) clearTimeout(this.probe_timer);
		this.probe_timer = setTimeout(() => {
			this.probe_timer = undefined;
			void this.probe();
		}, Math.max(1000, delay_ms));
		unref(this.probe_timer);
	}

	/** Boş batch: limit yakalamaya yeniden izin verdiğinde sunucu 200 yanıtlar. */
	private async probe(): Promise<void> {
		if(this.status !== 'quota_exceeded') return;
		const batch = this.new_batch([], 0, { records: 0, text_bodies: 0, binary_bodies: 0 });
		const result = await this.transmit(batch);
		this.dispose(batch);
		if(this.status !== 'quota_exceeded') return;

		if(result.kind === 'ok') {
			this.status = 'active';
			console.warn('[inspector] capturing resumed');
		} else if(result.kind === 'unauthorized') {
			this.disable('the ingest key was rejected (401): inspector disabled. Check `server_key`.');
		} else {
			this.enter_quota(result.kind === 'quota' ? (result.delay_ms ?? QUOTA_RETRY_MS) : QUOTA_RETRY_MS, result.reason);
		}
	}

	private clear_timers(): void {
		if(this.timer) clearTimeout(this.timer);
		if(this.probe_timer) clearTimeout(this.probe_timer);
		this.timer = undefined;
		this.probe_timer = undefined;
	}

	private warn_limited( key: string, message: string ): void {
		const last = this.warned.get(key) ?? 0;
		if(Date.now() - last < 60_000) return;
		this.warned.set(key, Date.now());
		console.warn(`[inspector] ${message}`);
	}

	// ---- flush / close ---------------------------------------------------------------

	has_work(): boolean {
		return this.status === 'active' && (this.queue.length > 0 || this.n_in_flight > 0);
	}

	// Pump'ı, uçuşta hiçbir şey kalmayana ve şu an gönderilebilecek bir şey olmayana kadar çalıştırır.
	private async drain(): Promise<void> {
		for(;;) {
			await this.pump();
			if(this.in_flight.size === 0) return;
			await Promise.race(this.in_flight);
		}
	}

	private with_timeout( work: Promise<void> ): Promise<void> {
		return new Promise(( resolve ) => {
			const timer = setTimeout(resolve, this.config.close_timeout_ms);
			unref(timer);
			work.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
		});
	}

	/** Şu an kuyrukta olanı gönderir (backoff / circuit'e uyarak); `close_timeout_ms` ile sınırlıdır. */
	async flush(): Promise<void> {
		if(this.status !== 'active') return;
		this.force = true;
		try {
			await this.with_timeout(this.drain());
		} finally {
			this.force = false;
		}
	}

	/** Tutulan her şeyin son teslim denemesi, backoff yok sayılır; sonra durur. */
	async close(): Promise<void> {
		if(this.status === 'closed') return;
		const was_active = this.status === 'active';
		this.closing = true;
		this.force = true;
		if(this.probe_timer) clearTimeout(this.probe_timer);
		try {
			if(was_active) await this.with_timeout(this.drain());
		} finally {
			this.status = 'closed';
			this.clear_timers();
			this.abort.abort();
			this.stop_capturing();
		}
	}

	stats(): PipelineStats {
		return {
			captured: this.captured,
			held_bytes: this.held_bytes(),
			sent_records: this.sent_records,
			sent_batches: this.sent_batches,
			rejected_records: this.rejected_records,
			dropped: { ...this.dropped },
			queued_records: this.queue.length,
			in_flight: this.n_in_flight,
			shed_level: this.level_cache,
			send_failures: this.send_failures,
			max_block_ms: this.max_block_ms,
			max_block_cpu_ms: this.max_block_cpu_ms,
		};
	}
}
