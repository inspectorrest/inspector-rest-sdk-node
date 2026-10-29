import type { HeadersLike, RawBody } from './types';
import { get_builtin } from './runtime';

// Gövde sınıflandırma. `approx_size` dışında buradaki her şey sıcak yolun dışında çalışır.

/** Sıcak yolda kullanılan ucuz boyut tahmini: kopya yok, encode yok. */
export const approx_size = ( body: RawBody ): number => {
	if(body == null) return 0;
	if(typeof body === 'string') return body.length;
	if(body instanceof Uint8Array) return body.byteLength;
	if(body instanceof ArrayBuffer) return body.byteLength;
	return 64;
};

const has_buffer = typeof Buffer !== 'undefined';
const text_encoder = new TextEncoder();

export const utf8_length = ( text: string ): number => {
	if(has_buffer) return Buffer.byteLength(text);
	let n = 0;
	for(let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if(c < 0x80) n += 1;
		else if(c < 0x800) n += 2;
		else if(c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
		else n += 3;
	}
	return n;
};

export const encode_utf8 = ( text: string ): Uint8Array => (has_buffer ? Buffer.from(text, 'utf8') : text_encoder.encode(text));

const buffer_mod = get_builtin<{ isUtf8?: ( input: Uint8Array | ArrayBuffer ) => boolean }>('node:buffer');
const strict_decoder = new TextDecoder('utf-8', { fatal: true });

const is_valid_utf8 = ( bytes: Uint8Array ): boolean => {
	if(buffer_mod?.isUtf8) return buffer_mod.isUtf8(bytes);
	try {
		strict_decoder.decode(bytes);
		return true;
	} catch {
		return false;
	}
};

const capitalized_cache = new Map<string, string>();

// `content-type` -> `Content-Type` (axios'un ve çoğu istemcinin sakladığı yazım).
const capitalized = ( name: string ): string => {
	let out = capitalized_cache.get(name);
	if(out === undefined) {
		out = name.replace(/(^|-)([a-z])/g, ( _m, dash: string, c: string ) => dash + c.toUpperCase());
		capitalized_cache.set(name, out);
	}
	return out;
};

/** Düz nesne, `Headers` veya axios `AxiosHeaders` içinden `name` başlığının (küçük harf) değeri. */
export const header_get = ( headers: HeadersLike, name: string ): string | undefined => {
	if(!headers || typeof headers !== 'object') return undefined;

	const bag = headers as Record<string, unknown>;
	let value = bag[name] ?? bag[capitalized(name)];
	if(value === undefined) {
		const h = headers as { get?: ( name: string ) => unknown };
		if(typeof h.get === 'function') {
			value = h.get(name);
		} else {
			for(const key of Object.keys(bag)) {
				if(key.toLowerCase() === name) {
					value = bag[key];
					break;
				}
			}
		}
	}
	return value == null || value === false ? undefined : String(Array.isArray(value) ? value[0] : value);
};

const TEXT_TYPES = new Set([
	'application/json', 'application/xml', 'application/javascript', 'application/x-javascript',
	'application/ecmascript', 'application/x-www-form-urlencoded', 'application/graphql', 'application/ndjson',
	'application/x-ndjson', 'application/yaml', 'application/x-yaml', 'application/sql', 'application/xhtml+xml',
]);

const BINARY_TYPES = new Set([
	'application/octet-stream', 'application/pdf', 'application/zip', 'application/gzip', 'application/x-gzip',
	'application/x-tar', 'application/x-7z-compressed', 'application/x-rar-compressed', 'application/zstd',
	'application/wasm', 'application/msword', 'application/vnd.ms-excel', 'application/x-protobuf',
	'application/protobuf', 'application/grpc', 'application/x-bzip2', 'application/vnd.apple.pkpass',
]);

/** `true`: content type'a göre binary, `false`: content type'a göre metin, `undefined`: bilinmiyor. */
export const content_type_kind = ( content_type: string | undefined ): boolean | undefined => {
	if(!content_type) return undefined;
	const type = (content_type.split(';')[0] ?? '').trim().toLowerCase();
	if(!type) return undefined;
	if(type.startsWith('text/') || TEXT_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml')) return false;
	if(type.startsWith('image/') && type !== 'image/svg+xml') return true;
	if(type.startsWith('audio/') || type.startsWith('video/') || type.startsWith('font/')) return true;
	if(BINARY_TYPES.has(type) || type.startsWith('application/vnd.openxmlformats') || type.endsWith('+zip')) return true;
	return undefined;
};

/** Yalnızca content type'a bakarak içeriği ayrılabilen gövde değerleri (stream'ler ve nesneler değil). */
export const is_flat_body = ( raw: unknown ): boolean => typeof raw === 'string' || raw instanceof Uint8Array || raw instanceof ArrayBuffer;

export const as_bytes = ( body: unknown ): Uint8Array | undefined => {
	if(body instanceof Uint8Array) return body;
	if(body instanceof ArrayBuffer) return new Uint8Array(body);
	return undefined;
};

export type Classified =
	| { kind: 'none' }
	| { kind: 'text'; text: string }
	| { kind: 'text_bytes'; bytes: Uint8Array }
	| { kind: 'binary'; bytes: Uint8Array | undefined; size: number | null }
	| { kind: 'stream' };

/** Başka bir thread'e kopyalanamayan gövdenin (stream, FormData, ...) yerine geçen kayıt. */
export const STREAM_BODY: { __inspector_stream: true } = { __inspector_stream: true };

export const is_stream_like = ( body: object ): boolean => {
	const b = body as Record<string, unknown>;
	return b.__inspector_stream === true
		|| typeof b.pipe === 'function'
		|| typeof b.getReader === 'function'
		|| (typeof Blob !== 'undefined' && body instanceof Blob)
		|| (typeof FormData !== 'undefined' && body instanceof FormData)
		|| typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function';
};

/** Gövdenin nasıl taşınacağına karar verir: satır içi metin, binary bayt (multipart) ya da yalnızca metadata. */
export const classify_body = ( body: RawBody, content_type: string | undefined ): Classified => {
	if(body == null) return { kind: 'none' };

	const by_type = content_type_kind(content_type);

	if(typeof body === 'string') {
		// Bir string, binary yükün özgün baytlarına geri çevrilemez.
		return by_type === true
			? { kind: 'binary', bytes: undefined, size: utf8_length(body) }
			: { kind: 'text', text: body };
	}

	const bytes = as_bytes(body);
	if(bytes) {
		if(by_type === true || (by_type === undefined && !is_valid_utf8(bytes)) || (by_type === false && !is_valid_utf8(bytes))) {
			return { kind: 'binary', bytes, size: bytes.byteLength };
		}
		return { kind: 'text_bytes', bytes };
	}

	if(typeof body === 'object') {
		if(body instanceof URLSearchParams) return { kind: 'text', text: body.toString() };
		if(is_stream_like(body)) return { kind: 'stream' };
		try {
			const json = JSON.stringify(body);
			return json === undefined ? { kind: 'none' } : { kind: 'text', text: json };
		} catch {
			return { kind: 'stream' };
		}
	}

	return { kind: 'text', text: String(body) };
};

/** UTF-8 `bytes` dizisini bir karakteri bölmeden en fazla `max` bayta keser. */
export const utf8_cut_index = ( bytes: Uint8Array, max: number ): number => {
	if(bytes.byteLength <= max) return bytes.byteLength;
	let end = max;
	// `end` konumundaki bayt bir devam baytıysa (10xxxxxx) geri çekil: kesim bir karakteri bölerdi.
	while(end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
	return end;
};
