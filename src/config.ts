import type { CaptureBodyRule, CompressionPreference, InspectorConfig } from './types';
import type { IngestRecord } from './schema';

export const SDK_NAME = 'inspector-rest-sdk-node';
export const SDK_VERSION = '0.0.1';

export interface ResolvedConfig {
	server_key: string;
	service: string | undefined;
	labels: InspectorConfig['labels'];
	capture_body: CaptureBodyRule;
	max_body_bytes: number | undefined;
	capture_binary: boolean;
	max_binary_bytes: number;
	sample_rate: number;
	include_hosts: string[];
	exclude_hosts: string[];
	include_paths: string[];
	exclude_paths: string[];
	redact_headers: string[];
	redact_fields: string[];
	redact_hook: ((record: IngestRecord) => void | false) | undefined;
	error_details: InspectorConfig['error_details'];
	batch_bytes: number;
	flush_interval_ms: number;
	max_queue_bytes: number;
	max_in_flight: number;
	timeout_ms: number;
	close_timeout_ms: number;
	in_progress_after_ms: number;
	compression: CompressionPreference;
	failure_threshold: number;
	circuit_open_ms: number;
	max_cpu_share: number;
	max_bytes_per_second: number;
	auto_flush: boolean;
	worker_thread: boolean;
	fetch: typeof fetch | undefined;
}

const MIB = 1024 * 1024;

const positive = ( value: number | undefined, fallback: number ): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback);

const list = ( value: string[] | undefined ): string[] => (Array.isArray(value) ? value.filter(( v ) => typeof v === 'string' && v !== '') : []);

export const resolve_config = ( input: InspectorConfig ): ResolvedConfig => {
	const rule = input.capture_body;
	const sample = input.sample_rate;

	return {
		server_key: input.server_key ?? '',
		service: input.service || undefined,
		labels: input.labels,
		capture_body: rule === 'on_error' || rule === 'never' ? rule : 'always',
		max_body_bytes: typeof input.max_body_bytes === 'number' && input.max_body_bytes >= 0 ? Math.floor(input.max_body_bytes) : undefined,
		capture_binary: input.capture_binary === true,
		max_binary_bytes: positive(input.max_binary_bytes, 10 * MIB),
		sample_rate: typeof sample === 'number' && Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1,
		include_hosts: list(input.include_hosts),
		exclude_hosts: list(input.exclude_hosts),
		include_paths: list(input.include_paths),
		exclude_paths: list(input.exclude_paths),
		redact_headers: list(input.redact_headers).map(( h ) => h.toLowerCase()),
		redact_fields: list(input.redact_fields).map(( f ) => f.toLowerCase()),
		redact_hook: input.redact_hook,
		error_details: input.error_details,
		batch_bytes: positive(input.batch_bytes, MIB),
		flush_interval_ms: positive(input.flush_interval_ms, 1000),
		max_queue_bytes: positive(input.max_queue_bytes, 64 * MIB),
		max_in_flight: Math.max(1, Math.floor(positive(input.max_in_flight, 4))),
		timeout_ms: positive(input.timeout_ms, 10_000),
		close_timeout_ms: positive(input.close_timeout_ms, 5000),
		in_progress_after_ms: positive(input.in_progress_after_ms, 2000),
		compression: input.compression ?? 'auto',
		failure_threshold: Math.max(1, Math.floor(positive(input.failure_threshold, 3))),
		circuit_open_ms: positive(input.circuit_open_ms, 30_000),
		max_cpu_share: positive(input.max_cpu_share, 0.1),
		max_bytes_per_second: positive(input.max_bytes_per_second, 20 * MIB),
		auto_flush: input.auto_flush !== false,
		worker_thread: input.worker_thread !== false,
		fetch: input.fetch,
	};
};

// ---- host / path filters ------------------------------------------------------------------

const pattern_to_regexp = ( pattern: string ): RegExp => new RegExp(`^${pattern.split('*').map(( part ) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

export interface UrlFilter {
	test( url: string ): boolean;
}

/** Host and path of an http(s) URL, without allocating a `URL`. */
export const split_url = ( url: string ): { host: string; path: string } => {
	const scheme = url.indexOf('://');
	const start = scheme === -1 ? 0 : scheme + 3;
	let end = url.length;
	for(let i = start; i < url.length; i++) {
		const c = url.charCodeAt(i);
		if(c === 47 || c === 63 || c === 35) { end = i; break; } // / ? #
	}
	let host = url.slice(start, end);
	const at = host.lastIndexOf('@');
	if(at !== -1) host = host.slice(at + 1);
	const colon = host.lastIndexOf(':');
	if(colon !== -1 && !host.endsWith(']')) host = host.slice(0, colon);

	let path_end = url.length;
	for(let i = end; i < url.length; i++) {
		const c = url.charCodeAt(i);
		if(c === 63 || c === 35) { path_end = i; break; }
	}
	return { host: host.toLowerCase(), path: url.slice(end, path_end) || '/' };
};

/** Returns undefined when no filter is configured (the hot path then skips URL parsing). */
export const create_url_filter = ( config: ResolvedConfig ): UrlFilter | undefined => {
	const compile = ( patterns: string[] ) => patterns.map(pattern_to_regexp);
	const include_hosts = compile(config.include_hosts);
	const exclude_hosts = compile(config.exclude_hosts);
	const include_paths = compile(config.include_paths);
	const exclude_paths = compile(config.exclude_paths);
	if(include_hosts.length + exclude_hosts.length + include_paths.length + exclude_paths.length === 0) return undefined;

	return {
		test: ( url ) => {
			const { host, path } = split_url(url);
			if(include_hosts.length > 0 && !include_hosts.some(( re ) => re.test(host))) return false;
			if(exclude_hosts.some(( re ) => re.test(host))) return false;
			if(include_paths.length > 0 && !include_paths.some(( re ) => re.test(path))) return false;
			return !exclude_paths.some(( re ) => re.test(path));
		},
	};
};
