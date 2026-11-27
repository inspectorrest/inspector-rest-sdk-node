import type { AxiosAdapter, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { http_error } from '../errors';
import { FAST } from '../fast';
import type { FastApi, Handle } from '../fast';
import { current_labels } from '../labels';
import { get_builtin } from '../runtime';
import type { Labels, Observer } from '../types';

// Reports the requests of an axios instance to the inspector. The instance's `adapter` is wrapped
// (not an interceptor): the headers and body seen there are the ones that go on the wire,
// including headers added by interceptors registered before or after this call.
// Nothing is copied or serialized here: the adapter hands over references.
//
//   const inspector = create_inspector({ server_key });
//   const eject = instrument_axios(axios, inspector, { labels: { service: 'billing' } });
//   axios.get(url, { inspector_labels: { op: 'list' } });
//
// Labels: `options.labels` < `with_labels(...)` context < `inspector_labels` in the
// request config. A request with its own `adapter` option skips the wrapper.
//
// Axios has no retry of its own, so there is no `retry` event and `attempt` is always 1.
// `status_as_error` (default true) reports 4xx/5xx responses accepted by `validateStatus` as
// `HttpError` and `settled(error)`; with `false` they settle as `ok`.
//
// Works with every axios adapter (http, fetch, xhr) and in every runtime.

declare module 'axios' {
	interface AxiosRequestConfig {
		/** Labels of this request; highest precedence. */
		inspector_labels?: Record<string, string | number | boolean | null | undefined>;
	}
}

type ObserverLike = Partial<Observer>;
type Adapter = AxiosAdapter;

// Whether `url` already carries a scheme or is protocol-relative ("https://...", "//host").
const is_absolute = ( url: string ): boolean => {
	if(url.charCodeAt(0) === 47) return url.charCodeAt(1) === 47; // "//"
	const colon = url.indexOf('://');
	if(colon < 1) return false;
	for(let i = 0; i < colon; i++) {
		const c = url.charCodeAt(i);
		const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
		if(!letter && !(i > 0 && ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46))) return false;
	}
	return true;
};

const encode = ( value: string ): string => encodeURIComponent(value)
	.replace(/%3A/gi, ':').replace(/%24/g, '$').replace(/%2C/gi, ',').replace(/%20/g, '+');

// Serializes flat params the way axios does; returns undefined for shapes that need axios' own
// serializer (nested objects, dates, custom serializers).
const simple_query = ( params: unknown ): string | undefined => {
	if(typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
	const parts: string[] = [];
	for(const [key, value] of Object.entries(params)) {
		if(value === null || value === undefined) continue;
		const items = Array.isArray(value) ? value : [value];
		const name = Array.isArray(value) ? `${key}[]` : key;
		for(const item of items) {
			if(typeof item === 'object' && item !== null) return undefined;
			parts.push(`${encode(name)}=${encode(String(item))}`);
		}
	}
	return parts.join('&');
};

// Full URL of a request without `instance.getUri(config)`, which merges the whole config again
// and is the most expensive step of instrumenting a request.
const full_url = ( instance: AxiosInstance, config: InternalAxiosRequestConfig ): string => {
	const raw = config.url ?? '';
	const base = config.baseURL;
	let url = raw;
	if(base && !is_absolute(raw)) {
		if(raw === '') {
			url = base;
		} else {
			const base_slash = base.charCodeAt(base.length - 1) === 47;
			const raw_slash = raw.charCodeAt(0) === 47;
			url = base_slash && raw_slash ? base + raw.slice(1) : base_slash || raw_slash ? base + raw : `${base}/${raw}`;
			// Consecutive slashes at the join are rare; they are normalized the way axios does.
			if(url.includes('//', base.length - 1) && !base.endsWith('//')) url = base.replace(/\/+$/, '') + '/' + raw.replace(/^\/+/, '');
		}
	}

	const hash = url.indexOf('#');
	if(hash !== -1) url = url.slice(0, hash);

	const params = config.params as unknown;
	if(params === undefined || params === null) return url;

	let query: string | undefined;
	if(!config.paramsSerializer) query = simple_query(params);
	if(query === undefined) {
		try {
			return instance.getUri(config);
		} catch {
			return url;
		}
	}
	if(query === '') return url;
	return url + (url.includes('?') ? '&' : '?') + query;
};

const has_keys = ( labels: Labels ): boolean => {
	for(const _key in labels) return true;
	return false;
};

const log_failure = ( name: string, err: unknown ): void => {
	console.error(`[inspector] ${name} failed:`, err);
};

const resolved = new WeakMap<AxiosInstance, Adapter>();

interface WithGetAdapter {
	getAdapter?: ( adapters: unknown, config?: unknown ) => Adapter;
}

const resolve_adapter = ( instance: AxiosInstance, original: unknown, config: InternalAxiosRequestConfig ): Adapter => {
	if(typeof original === 'function') return original as Adapter;
	const cached = resolved.get(instance);
	// The fetch adapter depends on the custom fetch implementation of `config.env`; the others do not.
	const env = (config as { env?: { fetch?: unknown; Request?: unknown; Response?: unknown } }).env;
	const custom_fetch = Boolean(env?.fetch || env?.Request || env?.Response);
	if(cached && !custom_fetch) return cached;

	const own = (instance as unknown as WithGetAdapter).getAdapter;
	let adapter: Adapter;
	if(typeof own === 'function') {
		adapter = own.call(instance, original, config);
	} else {
		const axios = get_builtin<WithGetAdapter & { default?: WithGetAdapter }>('axios');
		const get_adapter = axios?.getAdapter ?? axios?.default?.getAdapter;
		if(typeof get_adapter !== 'function') throw new Error('[inspector] cannot resolve the axios adapter: pass the default `axios` export or an instance with a function adapter');
		adapter = get_adapter(original, config);
	}
	if(!custom_fetch) resolved.set(instance, adapter);
	return adapter;
};

function instrument_axios( instance: AxiosInstance, observer: ObserverLike, options: instrument_axios.Options = {} ): () => void {
	const base_labels: Labels = options.labels ?? {};
	const base_for_fast = has_keys(base_labels) ? base_labels : undefined;
	const status_as_error = options.status_as_error !== false;
	const original = instance.defaults.adapter;

	const emit = <K extends keyof Observer>( name: K, payload: Parameters<Observer[K]>[0] ): void => {
		const method = observer?.[name] as ((p: unknown) => unknown) | undefined;
		if(typeof method !== 'function') return;
		try {
			const result = method.call(observer, payload);
			if(result && typeof (result as Promise<unknown>).then === 'function') {
				(result as Promise<unknown>).then(undefined, ( err: unknown ) => log_failure(name, err));
			}
		} catch (err) {
			log_failure(name, err);
		}
	};

	const wrapped: AxiosAdapter = ( config ) => {
		const inner = resolve_adapter(instance, original, config);
		const fast = (observer as { [FAST]?: FastApi } | undefined)?.[FAST];

		let request_id = '';
		let started = 0;
		let method = 'GET';
		let url = '';
		let labels: Labels | undefined;
		let handle: Handle | undefined;

		try {
			request_id = globalThis.crypto.randomUUID();
			started = performance.now();
			method = String(config.method ?? 'get').toUpperCase();
			url = full_url(instance, config);

			if(fast) {
				handle = fast.start(request_id, method, url, base_for_fast, config.inspector_labels, config.headers, config.data as never);
				if(!handle) return inner(config);
			} else {
				const ctx = current_labels();
				const own = config.inspector_labels;
				labels = own || has_keys(ctx) ? { ...base_labels, ...ctx, ...own } : base_labels;
				emit('on_request', { request_id, labels, attempt: 1, method, url, headers: config.headers, body: config.data as never });
			}
		} catch (err) {
			log_failure('adapter instrumentation', err);
			return inner(config);
		}

		const finish = ( response: AxiosResponse | undefined, error: unknown ): void => {
			const duration = performance.now() - started;
			let failure: unknown = error;
			let phase = response ? 'http' : 'network';

			if(response) {
				const raw = response.data as unknown;
				const bytes = raw instanceof ArrayBuffer || ArrayBuffer.isView(raw) ? raw.byteLength : undefined;
				if(handle && fast) {
					fast.response(handle, response.status, response.headers, duration);
					fast.body(handle, raw as never, bytes);
				} else {
					emit('on_response', { request_id, labels, attempt: 1, status: response.status, headers: response.headers, duration_ms: duration });
					emit('on_body', { request_id, labels, attempt: 1, bytes, read_ms: 0, raw_body: raw as never });
				}
				if(!error && status_as_error && response.status >= 400) failure = http_error(response.status, response.statusText);
				phase = 'http';
			}

			if(failure) {
				if(handle && fast) fast.error(handle, phase, failure);
				else emit('on_error', { request_id, labels, attempt: 1, phase, error: failure });
			}

			const outcome = failure ? 'error' : 'ok';
			if(handle && fast) fast.settled(handle, outcome, performance.now() - started, failure);
			else emit('on_settled', { request_id, labels, method, url, attempts: 1, outcome, duration_ms: performance.now() - started, error: failure });
		};

		return inner(config).then(
			( response ) => {
				try {
					finish(response, undefined);
				} catch (err) {
					log_failure('adapter instrumentation', err);
				}
				return response;
			},
			( error: unknown ) => {
				try {
					finish((error as { response?: AxiosResponse } | null)?.response, error);
				} catch (err) {
					log_failure('adapter instrumentation', err);
				}
				throw error;
			},
		);
	};

	instance.defaults.adapter = wrapped;

	return () => {
		if(instance.defaults.adapter === wrapped) instance.defaults.adapter = original;
	};
}

// `export =` modules can carry option types only through a namespace.
// eslint-disable-next-line @typescript-eslint/no-namespace
declare namespace instrument_axios {
	interface Options {
		/** Labels added to every request of the instance (lowest precedence). */
		labels?: Labels;
		/** Report 4xx/5xx responses accepted by `validateStatus` as errors (default true). */
		status_as_error?: boolean;
	}
}

export = instrument_axios;
