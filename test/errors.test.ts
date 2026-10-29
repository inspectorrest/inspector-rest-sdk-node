import { describe, expect, it } from 'vitest';
import { HttpError } from '../src';
import { http_error, serialize_error } from '../src/errors';
import { use_harness } from './support/harness';

describe('serialize_error', () => {
	it('keeps name, message, code, stack and request_id', () => {
		const error = Object.assign(new TypeError('bad'), { code: 'E_BAD', request_id: 'req-1' });
		expect(serialize_error(error)).toMatchObject({ name: 'TypeError', message: 'bad', code: 'E_BAD', request_id: 'req-1' });
		expect(serialize_error(error)?.stack).toContain('TypeError: bad');
	});

	it('follows the cause chain and AggregateError members', () => {
		const root = new Error('root');
		const middle = new Error('middle', { cause: root });
		const top = new Error('top', { cause: middle });
		const chain = serialize_error(top);
		expect(chain?.cause?.message).toBe('middle');
		expect(chain?.cause?.cause?.message).toBe('root');

		const aggregate = new AggregateError([new Error('a'), new RangeError('b')], 'many');
		expect(serialize_error(aggregate)?.errors?.map(( e ) => `${e.name}:${e.message}`)).toEqual(['Error:a', 'RangeError:b']);
	});

	it('survives cycles and thrown non-errors', () => {
		const a: Error & { cause?: unknown } = new Error('a');
		a.cause = a;
		expect(serialize_error(a)?.cause?.message).toBe('[circular]');
		expect(serialize_error('boom')).toEqual({ message: 'boom' });
		expect(serialize_error({ code: 'X', message: 'plain' })).toMatchObject({ code: 'X', message: 'plain' });
		expect(serialize_error(null)).toBeNull();
	});
});

describe('HttpError', () => {
	it('is named HttpError and carries the status', () => {
		const error = new HttpError(503, 'Service Unavailable');
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ name: 'HttpError', status: 503, status_text: 'Service Unavailable', message: 'HTTP 503 Service Unavailable' });
		expect(serialize_error(error)).toMatchObject({ name: 'HttpError', status: 503 });
	});

	it('is created without capturing a stack trace by the cheap factory', () => {
		const limit = Error.stackTraceLimit;
		const error = http_error(500);
		expect(Error.stackTraceLimit).toBe(limit);
		expect((error.stack ?? '').split('\n')).toHaveLength(1);
	});
});

describe('error_details hook', () => {
	const h = use_harness({ worker_thread: false });

	it('adds details to serialized errors and ignores a throwing hook', async () => {
		const good = h.make({ error_details: ( err ) => ({ status: (err as { status?: number }).status }) });
		good.on_request({ request_id: 'e1', method: 'GET', url: 'https://x.test/', headers: {} });
		good.on_error({ request_id: 'e1', attempt: 1, phase: 'http', error: Object.assign(new Error('x'), { status: 502 }) });
		good.on_settled({ request_id: 'e1', method: 'GET', url: 'https://x.test/', attempts: 1, outcome: 'error', duration_ms: 1 });
		await good.flush();
		expect(h.ingest.latest().get('e1')?.attempts[0]?.error?.details).toEqual({ status: 502 });

		const bad = h.make({ error_details: () => { throw new Error('hook bug'); } });
		bad.on_request({ request_id: 'e2', method: 'GET', url: 'https://x.test/', headers: {} });
		bad.on_error({ request_id: 'e2', attempt: 1, phase: 'network', error: new Error('y') });
		bad.on_settled({ request_id: 'e2', method: 'GET', url: 'https://x.test/', attempts: 1, outcome: 'error', duration_ms: 1 });
		await bad.flush();
		expect(h.ingest.latest().get('e2')?.attempts[0]?.error).toMatchObject({ name: 'Error', message: 'y' });
	});
});
