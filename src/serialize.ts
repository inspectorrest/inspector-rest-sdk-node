import {
	classify_body, encode_utf8, header_get, utf8_cut_index, utf8_length,
} from './bodies';
import { serialize_error } from './errors';
import { normalize_labels } from './labels';
import type {
	IngestAttempt, IngestBody, IngestError, IngestHeaders, IngestRecord, IngestRequestPart, IngestResponsePart,
} from './schema';
import { rec_failed } from './rec';
import type { Att, Rec } from './rec';
import type { CaptureBodyRule, HeadersLike, Labels, RawBody } from './types';

// Bir `Rec`'i JSON metnine çevirir. SDK'nın kendi zaman dilimlerinde çalışır (istek yolunda asla).
// Büyük gövde metinleri burada escape edilmez: kayıt, `Big`'in büyük bir gövdenin metnini
// işaretlediği segment listesi olarak döner. Batch builder `Big` kaynaklarını dilim dilim
// escape eder ve aralarda event loop'a söz bırakır.

/** Bu kadar karakterin / baytın üzerindeki metin dilimler halinde escape edilir. */
export const BIG_TEXT = 32 * 1024;

export class Big {
	source: string | Uint8Array;

	constructor( source: string | Uint8Array ) {
		this.source = source;
	}
}

export type Segment = string | Big;

export interface BinaryPart {
	name: string;
	content_type: string;
	data: Uint8Array;
}

export interface Serialized {
	segs: Segment[];
	parts: BinaryPart[];
	dropped_text: number;
	dropped_binary: number;
}

export interface SerializeSettings {
	/** Kimlik + config label'ları (zaten normalize edilmiş). */
	base_labels: Record<string, string>;
	capture_body: CaptureBodyRule;
	max_body_bytes: number | undefined;
	capture_binary: boolean;
	max_binary_bytes: number;
	redact_headers: Set<string>;
	redact_fields: Set<string>;
	redact_hook: ((record: IngestRecord) => void | false) | undefined;
	error_details: ((error: unknown) => unknown) | undefined;
}

export interface SerializeState {
	settings: SerializeSettings;
	/** Mevcut shedding seviyesi (0 yok, 1 binary, 2 metin gövdeler, 3 kayıtlar). */
	shed_level: number;
	next_part: number;
	label_cache: { ctx: Labels | undefined; base: Labels | undefined; lab: Labels | undefined; value: Record<string, string> | undefined };
}

export const create_state = ( settings: SerializeSettings ): SerializeState => ({
	settings, shed_level: 0, next_part: 0,
	label_cache: { ctx: undefined, base: undefined, lab: undefined, value: undefined },
});

const round = ( n: number ): number => Math.round(n * 1000) / 1000;
const REDACTED = '[redacted]';

const text_decoder = new TextDecoder();
const decode_utf8 = ( bytes: Uint8Array ): string => (typeof Buffer !== 'undefined'
	? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
	: text_decoder.decode(bytes));

// ---- header'lar ------------------------------------------------------------------------

// Header torbaları kendi enumerable property'leri üzerinden okunur: `AxiosHeaders` bunları böyle
// saklar (`toJSON()` çağırmak birkaç kat yavaştır). `Headers` ve diğer
// iterable'lar `entries()`'e düşer.
const headers_entries = ( headers: HeadersLike ): Array<[string, unknown]> => {
	if(!headers || typeof headers !== 'object') return [];
	const own = Object.entries(headers as Record<string, unknown>);
	if(own.length > 0) return own;

	const h = headers as { toJSON?: () => unknown; entries?: () => Iterable<[string, string]> };
	if(typeof h.entries === 'function') return Array.from(h.entries());
	if(typeof h.toJSON === 'function') {
		const plain = h.toJSON();
		return plain && typeof plain === 'object' ? Object.entries(plain) : [];
	}
	return own;
};

export const headers_to_wire = ( headers: HeadersLike, redact: Set<string> ): IngestHeaders | undefined => {
	if(!headers) return undefined;

	const out: IngestHeaders = {};
	for(const [name, value] of headers_entries(headers)) {
		if(value == null || value === false) continue;
		const key = name.toLowerCase();
		out[key] = redact.has(key) ? REDACTED : Array.isArray(value) ? value.map(String) : String(value);
	}
	return out;
};

// ---- redaction -------------------------------------------------------------------------

const escape_re = ( s: string ): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const redact_value = ( value: unknown, fields: Set<string>, depth: number ): unknown => {
	if(depth > 32 || value === null || typeof value !== 'object') return value;
	if(Array.isArray(value)) return value.map(( item ) => redact_value(item, fields, depth + 1));

	const out: Record<string, unknown> = {};
	for(const [key, item] of Object.entries(value)) {
		out[key] = fields.has(key.toLowerCase()) ? REDACTED : redact_value(item, fields, depth + 1);
	}
	return out;
};

export const redact_url = ( url: string, fields: Set<string> ): string => {
	if(fields.size === 0) return url;
	const query = url.indexOf('?');
	if(query === -1) return url;

	const hash = url.indexOf('#', query);
	const head = url.slice(0, query + 1);
	const tail = hash === -1 ? '' : url.slice(hash);
	const qs = url.slice(query + 1, hash === -1 ? undefined : hash).split('&').map(( pair ) => {
		const eq = pair.indexOf('=');
		const name = eq === -1 ? pair : pair.slice(0, eq);
		let decoded = name;
		try { decoded = decodeURIComponent(name); } catch { /* ham ad korunur */ }
		return fields.has(decoded.toLowerCase()) && eq !== -1 ? `${name}=${REDACTED}` : pair;
	}).join('&');
	return head + qs + tail;
};

const redact_text = ( text: string, content_type: string | undefined, fields: Set<string> ): string => {
	if(fields.size === 0) return text;
	const type = (content_type ?? '').toLowerCase();

	if(type.includes('x-www-form-urlencoded')) return redact_url(`?${text}`, fields).slice(1);

	if(type.includes('json') || /^\s*[{[]/.test(text)) {
		try {
			return JSON.stringify(redact_value(JSON.parse(text), fields, 0));
		} catch {
			let out = text;
			for(const field of fields) {
				out = out.replace(new RegExp(`("${escape_re(field)}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'gi'), `$1"${REDACTED}"`);
			}
			return out;
		}
	}
	return text;
};

// ---- hatalar ---------------------------------------------------------------------------

export const wire_error = ( raw: unknown, phase: string | null | undefined, settings: SerializeSettings ): IngestError | null => {
	const error = serialize_error(raw);
	if(!error) return null;

	const out: IngestError = { phase: phase ?? null, ...error };
	if(settings.error_details) {
		try {
			const details = settings.error_details(raw);
			if(details !== undefined && details !== null) out.details = details;
		} catch (err) {
			console.warn('[inspector] error_details threw, ignoring:', (err as Error)?.message);
		}
	}
	return out;
};

// ---- gövdeler --------------------------------------------------------------------------

interface BodyContext {
	st: SerializeState;
	rec_parts: BinaryPart[];
	bigs: Big[];
	counts: { text: number; binary: number };
}

const make_text_body = (
	ctx: BodyContext, source: string | Uint8Array, content_type: string | undefined, size: number | null,
): IngestBody => {
	const { settings } = ctx.st;
	let text_source: string | Uint8Array = source;
	let truncated = false;
	// Redaction yeniden yazımları ya da kesme uygulanmadan önceki özgün gövdenin boyutu.
	const original_size = size ?? (typeof source === 'string' ? utf8_length(source) : source.byteLength);

	if(typeof text_source === 'string') {
		if(settings.redact_fields.size > 0 && text_source.length <= 8 * 1024 * 1024) {
			text_source = redact_text(text_source, content_type, settings.redact_fields);
		}
	}

	const max = settings.max_body_bytes;
	if(max !== undefined) {
		if(typeof text_source === 'string') {
			if(text_source.length * 3 > max && utf8_length(text_source) > max) {
				const bytes = encode_utf8(text_source);
				text_source = decode_utf8(bytes.subarray(0, utf8_cut_index(bytes, max)));
				truncated = true;
			}
		} else if(text_source.byteLength > max) {
			text_source = text_source.subarray(0, utf8_cut_index(text_source, max));
			truncated = true;
		}
	}

	const body: IngestBody = { encoding: 'utf8', size: original_size, content_type: content_type ?? null };

	if(typeof text_source === 'string') {
		if(text_source.length > BIG_TEXT) {
			const big = new Big(text_source);
			ctx.bigs.push(big);
			body.text = big_token(ctx.bigs.length - 1);
		} else {
			body.text = text_source;
		}
	} else if(text_source.byteLength > BIG_TEXT) {
		const big = new Big(text_source);
		ctx.bigs.push(big);
		body.text = big_token(ctx.bigs.length - 1);
	} else {
		body.text = decode_utf8(text_source);
	}

	if(truncated) body.truncated = true;
	return body;
};

const big_token = ( index: number ): string => `\u0001ibig:${index}\u0001`;

const body_descriptor = (
	ctx: BodyContext, raw: RawBody, headers: HeadersLike, known_size: number | null | undefined,
	omit?: 'binary' | 'load', omit_size?: number,
): IngestBody | null => {
	const { settings } = ctx.st;

	if(omit) {
		const body: IngestBody = { encoding: 'none', size: omit_size ?? known_size ?? null, content_type: header_get(headers, 'content-type') ?? null, omitted: omit };
		if(omit === 'binary') body.binary = true;
		return body;
	}

	if(raw == null) {
		return typeof known_size === 'number' ? { encoding: 'none', size: known_size, content_type: header_get(headers, 'content-type') ?? null } : null;
	}

	const content_type = header_get(headers, 'content-type');

	const cls = classify_body(raw, content_type);
	switch(cls.kind) {
		case 'none':
			return null;
		case 'stream':
			return { encoding: 'none', size: known_size ?? null, content_type: content_type ?? null, omitted: 'stream' };
		case 'binary': {
			const base: IngestBody = { encoding: 'none', size: cls.size, content_type: content_type ?? null, binary: true };
			if(!settings.capture_binary || !cls.bytes) return { ...base, omitted: 'binary' };
			if(ctx.st.shed_level >= 1) {
				ctx.counts.binary++;
				return { ...base, omitted: 'load' };
			}
			if(cls.bytes.byteLength > settings.max_binary_bytes) {
				ctx.counts.binary++;
				return { ...base, omitted: 'too_large' };
			}
			const name = `b${++ctx.st.next_part}`;
			ctx.rec_parts.push({ name, content_type: content_type ?? 'application/octet-stream', data: cls.bytes });
			return { encoding: 'part', size: cls.size, content_type: content_type ?? null, binary: true, part: name };
		}
		case 'text':
		case 'text_bytes': {
			const size = cls.kind === 'text' ? null : cls.bytes.byteLength;
			if(ctx.st.shed_level >= 2) {
				ctx.counts.text++;
				return {
					encoding: 'none', content_type: content_type ?? null, omitted: 'load',
					size: size ?? (cls.kind === 'text' ? utf8_length(cls.text) : null),
				};
			}
			return make_text_body(ctx, cls.kind === 'text' ? cls.text : cls.bytes, content_type, size);
		}
	}
};

// ---- label'lar -------------------------------------------------------------------------

const resolve_labels = ( rec: Rec, st: SerializeState ): Record<string, string> => {
	const cache = st.label_cache;
	if(!rec.lab_extra && cache.value && cache.ctx === rec.ctx && cache.base === rec.lab_base && cache.lab === rec.lab) return cache.value;

	const merged = normalize_labels({ ...st.settings.base_labels, ...rec.lab_base, ...rec.ctx, ...rec.lab });
	if(rec.lab_extra) {
		const extra = Object.assign({}, ...rec.lab_extra) as Labels;
		Object.assign(merged, normalize_labels(extra));
		return merged;
	}
	cache.ctx = rec.ctx;
	cache.base = rec.lab_base;
	cache.lab = rec.lab;
	cache.value = merged;
	return merged;
};

// ---- kayıt -----------------------------------------------------------------------------

const attempt_to_wire = ( a: Att, rec: Rec, ctx: BodyContext ): IngestAttempt => {
	const { settings } = ctx.st;
	const out: IngestAttempt = { attempt: a.n, offset_ms: round(Math.max(0, a.t - rec.t0)) };

	if(a.has_req) {
		const request: IngestRequestPart = {
			headers: headers_to_wire(a.req_headers, settings.redact_headers) ?? {},
			proxy_url: a.proxy_url ?? null,
			body: body_descriptor(ctx, a.req_body, a.req_headers, undefined, a.req_omit, a.req_size),
		};
		out.request = request;
	}

	if(a.has_res || a.has_body) {
		const response: IngestResponsePart = {};
		if(a.has_res) {
			response.status = a.status ?? 0;
			response.headers = headers_to_wire(a.res_headers, settings.redact_headers) ?? {};
			response.duration_ms = a.res_duration_ms ?? null;
		}
		if(a.has_body) {
			response.read_ms = a.read_ms ?? null;
			response.parse_ok = a.parse_ok ?? null;
		}
		response.body = body_descriptor(ctx, a.res_body, a.res_headers, a.body_bytes, a.res_omit, a.res_size);
		out.response = response;
	}

	if(a.retry) {
		out.retry = {
			policy: a.retry.policy ?? null,
			stage: a.retry.stage ?? null,
			delay_ms: a.retry.delay_ms ?? null,
			exhausted: a.retry.exhausted ?? null,
		};
	}

	if(a.has_err) out.error = a.err_wire !== undefined ? a.err_wire : wire_error(a.err, a.err_phase, settings);
	return out;
};

export const serialize_record = ( rec: Rec, st: SerializeState ): Serialized | null => {
	const { settings } = st;
	const ctx: BodyContext = { st, rec_parts: [], bigs: [], counts: { text: 0, binary: 0 } };

	const outcome = rec.in_progress || rec.outcome === undefined ? null : rec_failed(rec) ? 'error' : 'ok';
	const in_progress = outcome === null;

	let error: IngestError | null = null;
	if(rec.has_err) {
		error = rec.err_wire !== undefined ? rec.err_wire : wire_error(rec.err, rec.err_phase, settings);
	} else if(rec.settled_error_wire !== undefined) {
		error = rec.settled_error_wire;
	} else if(rec.settled_error != null && !rec.attempts.some(( a ) => a.has_err && a.err === rec.settled_error)) {
		error = wire_error(rec.settled_error, null, settings);
	}

	const wire: IngestRecord = {
		request_id: rec.id,
		started_at: round(rec.started_wall),
		in_progress,
		method: rec.method,
		url: redact_url(rec.url, settings.redact_fields),
		labels: resolve_labels(rec, st),
		outcome,
		duration_ms: in_progress ? null : round(rec.duration_ms ?? Math.max(0, (rec.t_settled ?? rec.t0) - rec.t0)),
		attempts: rec.attempts.map(( a ) => attempt_to_wire(a, rec, ctx)),
	};
	if(error) wire.error = error;

	if(settings.redact_hook) {
		try {
			if(settings.redact_hook(wire) === false) return null;
		} catch (err) {
			console.warn('[inspector] redact_hook threw, record dropped:', (err as Error)?.message);
			return null;
		}
	}

	const json = JSON.stringify(wire);
	const segs: Segment[] = [];

	if(ctx.bigs.length === 0) {
		segs.push(json);
	} else {
		let cursor = 0;
		for(;;) {
			const at = json.indexOf('"\\u0001ibig:', cursor);
			if(at === -1) break;
			const end = json.indexOf('\\u0001"', at + 1) + '\\u0001"'.length;
			const index = Number(json.slice(at + '"\\u0001ibig:'.length, end - '\\u0001"'.length));
			segs.push(`${json.slice(cursor, at)}"`);
			segs.push(ctx.bigs[index] as Big);
			cursor = end - 1; // kapanış tırnağı sonraki string segmentiyle yazılır
		}
		segs.push(json.slice(cursor));
	}

	return { segs, parts: ctx.rec_parts, dropped_text: ctx.counts.text, dropped_binary: ctx.counts.binary };
};
