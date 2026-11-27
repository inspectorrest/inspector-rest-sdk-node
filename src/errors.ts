import type { IngestError } from './schema';

/** Error describing an HTTP status response (4xx/5xx). Same name as in the PHP SDK. */
export class HttpError extends Error {
	readonly status: number;
	readonly status_text: string;

	constructor( status: number, status_text = '', message?: string ) {
		super(message ?? `HTTP ${status}${status_text ? ` ${status_text}` : ''}`);
		this.name = 'HttpError';
		this.status = status;
		this.status_text = status_text;
	}
}

/**
 * Creates an `HttpError` without capturing a stack trace (it is never thrown, and capturing costs
 * more than the rest of the record).
 */
export const http_error = ( status: number, status_text = '' ): HttpError => {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 0;
	try {
		return new HttpError(status, status_text);
	} finally {
		Error.stackTraceLimit = limit;
	}
};

const MAX_DEPTH = 5;

type AnyRecord = Record<string, unknown>;

const text = ( value: unknown ): string | null => (typeof value === 'string' ? value : value == null ? null : String(value));

const serialize = ( err: unknown, depth: number, seen: Set<unknown> ): IngestError | null => {
	if(err == null) return null;
	if(typeof err !== 'object' && typeof err !== 'function') return { message: String(err) };
	if(seen.has(err)) return { message: '[circular]' };
	seen.add(err);

	const source = err as AnyRecord;
	const out: IngestError = {
		name: text(source.name),
		message: text(source.message) ?? (err instanceof Error ? '' : String(err)),
	};

	const code = source.code;
	if(typeof code === 'string' || typeof code === 'number') out.code = code;
	if(typeof source.stack === 'string') out.stack = source.stack;
	if(typeof source.request_id === 'string') out.request_id = source.request_id;
	if(err instanceof HttpError) out.status = err.status;

	if(depth < MAX_DEPTH) {
		if(source.cause != null) {
			const cause = serialize(source.cause, depth + 1, seen);
			if(cause) out.cause = cause;
		}
		if(Array.isArray(source.errors) && typeof AggregateError !== 'undefined' && err instanceof AggregateError) {
			out.errors = source.errors.map(( member ) => serialize(member, depth + 1, seen)).filter(( m ): m is IngestError => m !== null);
		}
	}

	return out;
};

/** Plain-object form of any thrown value, including the `cause` chain and `AggregateError` members. */
export const serialize_error = ( err: unknown ): IngestError | null => serialize(err, 0, new Set());
