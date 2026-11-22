import type { IngestRecord } from './schema';

export type LabelValue = string | number | boolean | null | undefined;
export type Labels = Record<string, LabelValue>;

/** Body value as handed over by an adapter. Only a reference is kept on the hot path. */
export type RawBody = string | Uint8Array | ArrayBuffer | URLSearchParams | object | null | undefined;

/** Header bag: plain object, `Headers`, or an object with `toJSON()` (axios). */
export type HeadersLike = Record<string, unknown> | { toJSON(): unknown } | Iterable<[string, string]> | null | undefined;

interface Base {
	request_id: string;
	/** Request-level labels given by the adapter (highest precedence). */
	labels?: Labels | undefined;
}

export interface RequestPayload extends Base {
	attempt?: number | undefined;
	method: string;
	url: string;
	headers?: HeadersLike;
	proxy_url?: string | null | undefined;
	body?: RawBody;
}

export interface ResponsePayload extends Base {
	attempt?: number | undefined;
	status: number;
	headers?: HeadersLike;
	duration_ms?: number | null | undefined;
}

export interface BodyPayload extends Base {
	attempt?: number | undefined;
	bytes?: number | null | undefined;
	parse_ok?: boolean | null | undefined;
	read_ms?: number | null | undefined;
	raw_body?: RawBody;
}

export interface RetryPayload extends Base {
	attempt?: number | undefined;
	policy?: unknown;
	stage?: string | null | undefined;
	delay_ms?: number | null | undefined;
	exhausted?: boolean | null | undefined;
}

export interface ErrorPayload extends Base {
	/** `null`/`undefined` (or phase `domain`) makes it a request-level error. */
	attempt?: number | null | undefined;
	phase?: string | null | undefined;
	error: unknown;
}

export interface SettledPayload extends Base {
	method?: string | undefined;
	url?: string | undefined;
	attempts?: number | undefined;
	outcome: 'ok' | 'error' | string;
	duration_ms?: number | null | undefined;
	error?: unknown;
}

/** Lifecycle observer implemented by `create_inspector(...)` and consumed by the adapters. */
export interface Observer {
	on_request(p: RequestPayload): void;
	on_response(p: ResponsePayload): void;
	on_body(p: BodyPayload): void;
	on_retry(p: RetryPayload): void;
	on_error(p: ErrorPayload): void;
	on_settled(p: SettledPayload): void;
}

export type CaptureBodyRule = 'always' | 'on_error' | 'never';
export type CompressionPreference = 'auto' | 'zstd' | 'gzip' | 'none';

export interface InspectorConfig {
	/** Ingest key (`irk_<org-slug>_<secret>`) of an environment. */
	server_key?: string | undefined;
	/** Override of the ingest origin; for local development only. Derived from the key when omitted. */
	server_url?: string | undefined;
	service?: string | undefined;
	labels?: Labels | undefined;

	/** `always` (default), `on_error` (bodies kept only for failed requests) or `never`. */
	capture_body?: CaptureBodyRule | undefined;
	/** Text bodies are cut at this many UTF-8 bytes. Unlimited by default. */
	max_body_bytes?: number | undefined;
	/** Upload binary bodies as multipart parts. Off by default (metadata only). */
	capture_binary?: boolean | undefined;
	/** Binary bodies above this size are not uploaded (default 10 MiB). */
	max_binary_bytes?: number | undefined;
	/** Fraction of requests recorded, 0..1 (default 1). */
	sample_rate?: number | undefined;
	/** Host patterns (`*` wildcard); when set only matching hosts are recorded. */
	include_hosts?: string[] | undefined;
	exclude_hosts?: string[] | undefined;
	/** Path patterns (`*` wildcard, matched against the path without query string). */
	include_paths?: string[] | undefined;
	exclude_paths?: string[] | undefined;

	/** Header names whose values are replaced with `[redacted]`. */
	redact_headers?: string[] | undefined;
	/** Field names redacted in JSON and form bodies and in URL query strings. */
	redact_fields?: string[] | undefined;
	/** Last-chance hook on the wire record; mutate it in place or return `false` to drop the record. */
	redact_hook?: ((record: IngestRecord) => void | false) | undefined;
	/** Adds the error's own fields as `details` to serialized errors. A throwing hook is ignored. */
	error_details?: ((error: unknown) => unknown) | undefined;

	/** A batch is sent at this many bytes (default 1 MiB) ... */
	batch_bytes?: number | undefined;
	/** ... or after this many ms (default 1000). */
	flush_interval_ms?: number | undefined;
	/** Byte bound of everything the SDK holds (default 64 MiB); the oldest records are dropped beyond it. */
	max_queue_bytes?: number | undefined;
	/** Batches sent concurrently (default 4). */
	max_in_flight?: number | undefined;
	/** Per-request send timeout (default 10000 ms). */
	timeout_ms?: number | undefined;
	/** `close()` and `flush()` stop waiting after this many ms (default 5000). */
	close_timeout_ms?: number | undefined;
	/** A request still running after this many ms is reported as in progress (default 2000). */
	in_progress_after_ms?: number | undefined;
	compression?: CompressionPreference | undefined;
	/** Consecutive failed sends before the circuit opens (default 3). */
	failure_threshold?: number | undefined;
	/** How long the circuit stays open (default 30000 ms). */
	circuit_open_ms?: number | undefined;
	/** Load budget: share of the application thread the SDK may use (serialization, or copying records to the worker thread). Default 0.1. */
	max_cpu_share?: number | undefined;
	/** Load budget: compressed bytes per second sent (default 20 MiB). */
	max_bytes_per_second?: number | undefined;
	/**
	 * Serialize, compress and send on a worker thread (default true on Node). Falls back to the
	 * main thread when `redact_hook`, `error_details` or a custom `fetch` is configured, or when
	 * worker threads are unavailable.
	 */
	worker_thread?: boolean | undefined;
	/** Flush on `beforeExit` and SIGTERM / SIGINT (default true). */
	auto_flush?: boolean | undefined;
	/** `fetch` implementation used for sending (default: global `fetch`). */
	fetch?: typeof fetch | undefined;
}

export interface InspectorStats {
	state: 'active' | 'quota_exceeded' | 'disabled' | 'closed';
	captured: number;
	sent_records: number;
	sent_batches: number;
	rejected_records: number;
	dropped: { records: number; text_bodies: number; binary_bodies: number };
	held_bytes: number;
	queued_records: number;
	pending_requests: number;
	in_flight: number;
	shed_level: 0 | 1 | 2 | 3;
	send_failures: number;
	/** Longest synchronous stretch (ms, wall clock) the SDK ran on the application's thread (serialization / copy slices). */
	max_block_ms: number;
	/** Longest thread CPU time (ms) of those stretches: what the SDK computed, without time the OS gave to other threads. Equals `max_block_ms` where the runtime has no thread CPU clock. */
	max_block_cpu_ms: number;
}

export interface Inspector extends Observer {
	/** Sends everything queued so far and waits (bounded by `close_timeout_ms`). Safe in `ctx.waitUntil(...)`. */
	flush(): Promise<void>;
	/** Final flush including requests still in flight, then stops the inspector. */
	close(): Promise<void>;
	stats(): InspectorStats;
}
