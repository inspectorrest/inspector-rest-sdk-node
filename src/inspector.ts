import { approx_size, content_type_kind, header_get, is_flat_body } from './bodies';
import { create_url_filter, resolve_config } from './config';
import { FAST } from './fast';
import type { FastApi } from './fast';
import { install_exit_hooks } from './exit_hooks';
import { resolve_origin } from './key';
import { current_labels } from './labels';
import type { ShedLevel } from './load';
import type { Pipeline } from './pipeline';
import { Rec } from './rec';
import { get_builtin, is_node } from './runtime';
import { resolve_runtime_identity } from './runtime_identity';
import { create_serialize_settings } from './settings';
import { Transport } from './transport';
import type {
	BodyPayload, ErrorPayload, Inspector, InspectorConfig, InspectorStats, RequestPayload, ResponsePayload, RetryPayload, SettledPayload,
} from './types';
import { WorkerPipeline } from './worker_pipeline';
import type * as Fs from 'node:fs';
import type * as Path from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';

// Merges the lifecycle events (`on_request`, `on_response`, `on_body`, `on_retry`,
// `on_error`, `on_settled`) into ONE record per request and hands finished records to the
// pipeline (`Transport` on the main thread, or `WorkerPipeline` on a worker thread).
// The `on_*` methods are the hot path: they only keep references, never copy, encode or throw.
//
// Labels merge per key, later ones win: runtime identity (`server_host`,
// `app_package`, `app_commit`) < config `labels` < `with_labels(...)` context < request labels
// given by the adapter. The context is captured when the request starts.
//
// `app_package` / `app_commit` point at the package that calls `create_inspector(...)`, so the
// stack is taken synchronously at the start of this function.

const SWEEP_MS = 500;
// A request that never settles (already reported as "in progress") is forgotten after this long.
const ABANDON_MS = 11 * 60 * 1000;
// Upper bound of the requests tracked at the same time.
const MAX_PENDING = 100_000;

const noop_inspector = (): Inspector => ({
	on_request: () => {},
	on_response: () => {},
	on_body: () => {},
	on_retry: () => {},
	on_error: () => {},
	on_settled: () => {},
	flush: () => Promise.resolve(),
	close: () => Promise.resolve(),
	stats: () => ({
		state: 'disabled', captured: 0, sent_records: 0, sent_batches: 0, rejected_records: 0,
		dropped: { records: 0, text_bodies: 0, binary_bodies: 0 }, held_bytes: 0, queued_records: 0,
		pending_requests: 0, in_flight: 0, shed_level: 0, send_failures: 0, max_block_ms: 0, max_block_cpu_ms: 0,
	} satisfies InspectorStats),
});

// The compiled worker file sits next to this file; when running from source (tests) it is found under `dist/`.
const find_worker_file = (): string | undefined => {
	const fs = get_builtin<typeof Fs>('node:fs');
	const path = get_builtin<typeof Path>('node:path');
	if(!fs || !path || typeof __dirname !== 'string') return undefined;
	for(const candidate of [path.join(__dirname, 'worker.js'), path.resolve(__dirname, '../dist/src/worker.js')]) {
		if(fs.existsSync(candidate)) return candidate;
	}
	return undefined;
};

export const create_inspector = ( config: InspectorConfig = {} ): Inspector => {
	const caller_stack = new Error().stack;
	const cfg = resolve_config(config);

	if(!cfg.server_key) {
		console.warn('[inspector] server_key not provided: nothing will be sent (use the ingest key of an environment, irk_…)');
		return noop_inspector();
	}

	let origin: string | undefined;
	try {
		origin = resolve_origin(cfg.server_key, config.server_url || undefined);
	} catch {
		console.warn(`[inspector] invalid server_url "${config.server_url}": nothing will be sent`);
		return noop_inspector();
	}
	if(!origin) {
		console.warn('[inspector] server_key is not an ingest key (irk_<org-slug>_<secret>): nothing will be sent');
		return noop_inspector();
	}

	const settings = create_serialize_settings(cfg);
	const identity = resolve_runtime_identity(caller_stack);
	const instance_id = globalThis.crypto.randomUUID();

	const pending = new Map<string, Rec>();
	const queued = new Map<string, Rec>();
	let sweep_timer: ReturnType<typeof setInterval> | undefined;

	const keep_bodies = cfg.capture_body !== 'never';
	const sample = cfg.sample_rate;
	const filter = create_url_filter(cfg);

	// ---- pipeline --------------------------------------------------------------------

	const hooks = {
		on_dequeue: ( rec: Rec ) => {
			if(queued.get(rec.id) === rec) queued.delete(rec.id);
		},
		on_capture_stopped: () => {
			pending.clear();
			queued.clear();
			stop_sweep();
		},
	};

	const make_local = (): Pipeline => new Transport(cfg, origin, identity, settings, hooks, instance_id);

	const make_worker = (): Pipeline | undefined => {
		if(!cfg.worker_thread || !is_node()) return undefined;
		if(cfg.redact_hook || cfg.error_details || cfg.fetch) return undefined;
		const wt = get_builtin<typeof WorkerThreads>('node:worker_threads');
		const file = find_worker_file();
		if(!wt || !file) return undefined;

		try {
			return new WorkerPipeline(cfg, settings, hooks, file, wt, origin, instance_id, identity, ( reason, leftovers ) => {
				console.warn(`[inspector] ${reason}; continuing on the main thread`);
				pipeline = make_local();
				for(const rec of leftovers) pipeline.enqueue(rec);
			}, ( message ) => console.warn(message));
		} catch (err) {
			console.warn(`[inspector] worker thread unavailable (${(err as Error)?.message}); continuing on the main thread`);
			return undefined;
		}
	};

	let pipeline: Pipeline = make_worker() ?? make_local();

	// ---- "in progress" records ------------------------------------------------------

	const report_in_progress = ( rec: Rec ): void => {
		rec.progress_sent = true;
		const snapshot = rec.snapshot();
		rec.snapshot_queued = snapshot;
		pipeline.enqueue(snapshot);
	};

	const sweep = (): void => {
		const t = performance.now();
		for(const rec of pending.values()) {
			const age = t - rec.t0;
			if(age < cfg.in_progress_after_ms) break;
			if(age > ABANDON_MS) {
				pending.delete(rec.id);
				continue;
			}
			if(!rec.progress_sent) report_in_progress(rec);
		}
		if(pending.size === 0) stop_sweep();
	};

	function stop_sweep(): void {
		if(sweep_timer === undefined) return;
		clearInterval(sweep_timer);
		sweep_timer = undefined;
	}

	const start_sweep = (): void => {
		if(sweep_timer !== undefined) return;
		sweep_timer = setInterval(sweep, SWEEP_MS);
		(sweep_timer as { unref?: () => void }).unref?.();
	};

	// ---- hot path ---------------------------------------------------------------------

	const find = ( id: string ): Rec | undefined => pending.get(id) ?? queued.get(id);

	// Corrects the byte accounting when the size of a record changes.
	const touch = ( rec: Rec, before: number ): void => {
		const delta = rec.size - before;
		if(delta !== 0 && rec.t_queued > 0) pipeline.adjust_queued(delta);
	};

	// The number of running requests is bounded; beyond it the oldest is forgotten.
	const remember = ( rec: Rec ): void => {
		if(pending.size >= MAX_PENDING) {
			const oldest = pending.keys().next();
			if(!oldest.done) pending.delete(oldest.value);
		}
		pending.set(rec.id, rec);
		if(sweep_timer === undefined) start_sweep();
	};

	const known_binary = ( raw: unknown, headers: unknown ): boolean => is_flat_body(raw) && content_type_kind(header_get(headers as never, 'content-type')) === true;

	// Load budget: level 1 detaches binary bodies, level 2 all bodies from the record (the memory is
	// freed right away); only the size of a detached body is sent.
	const shed_bodies = ( rec: Rec, level: ShedLevel ): void => {
		let text = 0;
		let binary = 0;
		for(const a of rec.attempts) {
			if(a.req_body != null && a.req_omit === undefined) {
				const bin = known_binary(a.req_body, a.req_headers);
				if(level >= 2 || bin) {
					a.req_omit = 'load';
					a.req_size = approx_size(a.req_body);
					rec.size -= a.req_size;
					a.req_body = undefined;
					if(bin) binary++; else text++;
				}
			}
			if(a.res_body != null && a.res_omit === undefined) {
				const bin = known_binary(a.res_body, a.res_headers);
				if(level >= 2 || bin) {
					a.res_omit = 'load';
					a.res_size = approx_size(a.res_body);
					rec.size -= a.res_size;
					a.res_body = undefined;
					if(bin) binary++; else text++;
				}
			}
		}
		if(text + binary > 0) pipeline.note_dropped({ text_bodies: text, binary_bodies: cfg.capture_binary ? binary : 0 });
	};

	const finalize = ( rec: Rec ): void => {
		if(cfg.capture_body === 'on_error' && !rec.failed()) rec.release_bodies();

		const level = pipeline.level();
		if(level === 3) {
			pipeline.note_dropped({ records: 1 });
			return;
		}
		if(level >= 1 && cfg.capture_binary) shed_bodies(rec, level);
		else if(level >= 2) shed_bodies(rec, level);

		if(rec.snapshot_queued) rec.snapshot_queued.superseded = true;
		rec.started_wall = Date.now() - (performance.now() - rec.t0);
		queued.set(rec.id, rec);
		pipeline.enqueue(rec);
	};

	const on_request = ( p: RequestPayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			let rec = find(p.request_id);
			if(!rec) {
				if(sample < 1 && Math.random() >= sample) return;
				if(filter && !filter.test(p.url)) return;
				rec = new Rec(p.request_id, performance.now(), p.method, p.url, current_labels());
				remember(rec);
			}
			const before = rec.size;
			rec.on_request(p, keep_bodies);
			touch(rec, before);
		} catch { /* the inspector never affects the request */ }
	};

	const on_response = ( p: ResponsePayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			const rec = find(p.request_id);
			if(!rec) return;
			const before = rec.size;
			rec.on_response(p);
			touch(rec, before);
		} catch { /* ignore */ }
	};

	const on_body = ( p: BodyPayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			const rec = find(p.request_id);
			if(!rec) return;
			const before = rec.size;
			rec.on_body(p, keep_bodies);
			touch(rec, before);
		} catch { /* ignore */ }
	};

	const on_retry = ( p: RetryPayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			const rec = find(p.request_id);
			if(!rec) return;
			const before = rec.size;
			rec.on_retry(p);
			touch(rec, before);
		} catch { /* ignore */ }
	};

	const on_error = ( p: ErrorPayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			const rec = find(p.request_id);
			if(!rec) return;
			const before = rec.size;
			rec.on_error(p);
			touch(rec, before);
		} catch { /* ignore */ }
	};

	const on_settled = ( p: SettledPayload ): void => {
		if(pipeline.status !== 'active') return;
		try {
			const rec = pending.get(p.request_id);
			if(!rec) return;

			rec.on_settled(p, performance.now());
			if(!rec.method && p.method) rec.method = p.method;
			if(!rec.url && p.url) rec.url = p.url;
			pending.delete(p.request_id);
			finalize(rec);
		} catch { /* ignore */ }
	};

	// Bundled adapters: same behavior as the events, without the lookups and payload objects.
	const fast: FastApi = {
		start: ( request_id, method, url, base_labels, labels, headers, body ) => {
			if(pipeline.status !== 'active') return undefined;
			if(sample < 1 && Math.random() >= sample) return undefined;
			if(filter && !filter.test(url)) return undefined;

			const rec = new Rec(request_id, performance.now(), method, url, current_labels());
			if(base_labels) rec.lab_base = base_labels;
			if(labels) rec.lab = labels;
			const a = rec.att(1);
			a.has_req = true;
			a.req_headers = headers;
			if(keep_bodies && body != null) {
				a.req_body = body;
				rec.size += approx_size(body);
			}
			remember(rec);
			return rec;
		},
		response: ( rec, status, headers, duration_ms ) => {
			const a = rec.att(1);
			a.has_res = true;
			a.status = status;
			a.res_headers = headers;
			a.res_duration_ms = duration_ms;
		},
		body: ( rec, raw_body, bytes ) => {
			const a = rec.att(1);
			a.has_body = true;
			if(bytes !== undefined) a.body_bytes = bytes;
			if(keep_bodies && raw_body != null) {
				const before = rec.size;
				a.res_body = raw_body;
				rec.size += approx_size(raw_body);
				touch(rec, before);
			}
		},
		error: ( rec, phase, error ) => {
			const before = rec.size;
			rec.size += 256;
			const a = rec.att(1);
			a.has_err = true;
			a.err_phase = phase;
			a.err = error;
			touch(rec, before);
		},
		settled: ( rec, outcome, duration_ms, error ) => {
			if(pipeline.status !== 'active' || pending.get(rec.id) !== rec) return;
			rec.settle(outcome, duration_ms, error, performance.now());
			pending.delete(rec.id);
			finalize(rec);
		},
	};

	// ---- lifecycle ----------------------------------------------------------------------

	const remove_exit_hooks = cfg.auto_flush
		? install_exit_hooks(() => pipeline.flush(), () => pipeline.has_work())
		: () => {};

	let closing: Promise<void> | undefined;

	const close = (): Promise<void> => {
		closing ??= (async () => {
			remove_exit_hooks();
			stop_sweep();
			if(pipeline.status === 'active') {
				for(const rec of pending.values()) if(!rec.progress_sent) report_in_progress(rec);
			}
			await pipeline.close();
			pending.clear();
			queued.clear();
		})();
		return closing;
	};

	const stats = (): InspectorStats => ({
		...pipeline.stats(),
		state: pipeline.status,
		pending_requests: pending.size,
	});

	return {
		on_request, on_response, on_body, on_retry, on_error, on_settled,
		flush: () => pipeline.flush(),
		close,
		stats,
		[FAST]: fast,
	} as Inspector;
};
