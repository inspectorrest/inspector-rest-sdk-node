import { approx_size, as_bytes, classify_body, content_type_kind, header_get, is_flat_body, STREAM_BODY } from './bodies';
import type { Att, Rec } from './rec';
import { wire_error } from './serialize';
import type { SerializeSettings } from './serialize';
import type { HeadersLike, RawBody } from './types';

// A record handed to another thread is copied with the structured clone algorithm. Values it
// cannot carry (Error objects, `Headers`, streams, `URLSearchParams`, retry policies containing
// functions) are converted first; the rest is passed by reference and
// copied by the runtime.

const sanitize_policy = ( policy: unknown ): unknown => {
	if(policy === null || policy === undefined || typeof policy === 'string' || typeof policy === 'number' || typeof policy === 'boolean') return policy;
	try {
		return JSON.parse(JSON.stringify(policy)) as unknown;
	} catch {
		return String(policy);
	}
};

const transferable_headers = ( headers: HeadersLike ): HeadersLike => {
	if(!headers || typeof headers !== 'object') return undefined;
	const h = headers as { entries?: () => Iterable<[string, string]> };
	// `Headers` keeps its entries internally (no own properties) and cannot be cloned.
	if(typeof h.entries === 'function' && Object.keys(headers).length === 0) return Object.fromEntries(h.entries());
	return headers;
};

const transferable_body = ( raw: RawBody, headers: HeadersLike ): RawBody => {
	if(raw == null || typeof raw === 'string') return raw;

	const bytes = as_bytes(raw);
	if(bytes) {
		// A small view on a large (pooled) buffer would drag the whole buffer along.
		return bytes.buffer.byteLength > bytes.byteLength * 2 && bytes.byteLength < 65536 ? new Uint8Array(bytes) : raw;
	}

	const cls = classify_body(raw, header_get(headers, 'content-type'));
	if(cls.kind === 'text') return cls.text;
	if(cls.kind === 'stream') return STREAM_BODY;
	return undefined;
};

// With `capture_binary` off binary bodies are not uploaded: only their size is sent.
const set_aside_binary = ( a: Att ): void => {
	if(is_flat_body(a.req_body) && content_type_kind(header_get(a.req_headers, 'content-type')) === true) {
		a.req_omit = 'binary';
		a.req_size = approx_size(a.req_body);
		a.req_body = undefined;
	}
	if(is_flat_body(a.res_body) && content_type_kind(header_get(a.res_headers, 'content-type')) === true) {
		a.res_omit = 'binary';
		a.res_size = approx_size(a.res_body);
		a.res_body = undefined;
	}
};

export const prepare_for_transfer = ( rec: Rec, settings: SerializeSettings ): void => {
	const settled_error = rec.settled_error;
	if(settled_error != null) {
		const duplicate = rec.attempts.some(( a ) => a.has_err && a.err === settled_error);
		rec.settled_error_wire = duplicate ? null : wire_error(settled_error, null, settings);
		rec.settled_error = undefined;
	}

	for(const a of rec.attempts) {
		if(a.has_err) {
			a.err_wire = wire_error(a.err, a.err_phase, settings);
			a.err = undefined;
		}
		if(!settings.capture_binary) set_aside_binary(a);
		a.req_headers = transferable_headers(a.req_headers);
		a.res_headers = transferable_headers(a.res_headers);
		a.req_body = transferable_body(a.req_body, a.req_headers);
		a.res_body = transferable_body(a.res_body, a.res_headers);
		if(a.retry) a.retry = { policy: sanitize_policy(a.retry.policy), stage: a.retry.stage, delay_ms: a.retry.delay_ms, exhausted: a.retry.exhausted };
	}

	if(rec.has_err) {
		rec.err_wire = wire_error(rec.err, rec.err_phase, settings);
		rec.err = undefined;
	}
};
