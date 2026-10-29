import { describe, expect, it } from 'vitest';
import type { IngestRecord } from '../src/schema';
import { MODES, use_harness } from './support/harness';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]);

describe.each(MODES)('bodies ($name)', ({ worker_thread }) => {
	const h = use_harness({ worker_thread });

	const send = async ( inspector: ReturnType<typeof h.make>, id: string, parts: {
		request_body?: unknown; response_body?: unknown; request_headers?: Record<string, string>; response_headers?: Record<string, string>; failed?: boolean;
	} = {} ): Promise<IngestRecord | undefined> => {
		inspector.on_request({ request_id: id, method: 'POST', url: 'https://x.test/a', headers: parts.request_headers ?? { 'Content-Type': 'application/json' }, body: parts.request_body as never });
		inspector.on_response({ request_id: id, status: parts.failed ? 500 : 200, headers: parts.response_headers ?? { 'content-type': 'application/json' }, duration_ms: 1 });
		inspector.on_body({ request_id: id, bytes: 0, raw_body: parts.response_body as never });
		if(parts.failed) inspector.on_error({ request_id: id, attempt: 1, phase: 'http', error: new Error('boom') });
		inspector.on_settled({ request_id: id, method: 'POST', url: 'https://x.test/a', attempts: 1, outcome: parts.failed ? 'error' : 'ok', duration_ms: 2 });
		await inspector.flush();
		return h.ingest.latest().get(id);
	};

	it('carries text bodies in full by default, including large ones (sliced escaping stays exact)', async () => {
		const inspector = h.make();
		const small = '{"name":"Zoë 😀","quote":"\\"x\\"","line":"a\\nb"}';
		const unit = 'ünï"cödé\\ 😀 \n\t  ';
		const large = unit.repeat(Math.ceil(300_000 / unit.length));
		const record = await send(inspector, 't1', { request_body: small, response_body: large });
		const request_body = record?.attempts[0]?.request?.body;
		const response_body = record?.attempts[0]?.response?.body;
		expect(request_body).toMatchObject({ encoding: 'utf8', text: small, size: Buffer.byteLength(small), content_type: 'application/json' });
		expect(response_body?.text).toBe(large);
		expect(response_body?.size).toBe(Buffer.byteLength(large));
		expect(response_body?.truncated).toBeUndefined();
	});

	it('decodes Uint8Array text bodies, including large ones split inside multi-byte characters', async () => {
		const inspector = h.make();
		const large = 'çı😀'.repeat(60_000);
		const record = await send(inspector, 't2', { response_body: Buffer.from(large) });
		expect(record?.attempts[0]?.response?.body?.text).toBe(large);
	});

	it('truncates at max_body_bytes on a character boundary', async () => {
		const inspector = h.make({ max_body_bytes: 10 });
		const record = await send(inspector, 't3', { request_body: 'aaaaaaaaa😀bbb', response_body: 'short' });
		const body = record?.attempts[0]?.request?.body;
		expect(body).toMatchObject({ truncated: true, text: 'aaaaaaaaa', size: Buffer.byteLength('aaaaaaaaa😀bbb') });
		expect(record?.attempts[0]?.response?.body).toMatchObject({ text: 'short' });
		expect(record?.attempts[0]?.response?.body?.truncated).toBeUndefined();
	});

	it('capture_body "never" drops bodies and "on_error" keeps them only for failed requests', async () => {
		const never = h.make({ capture_body: 'never' });
		const a = await send(never, 'n1', { request_body: 'secret', response_body: 'payload' });
		expect(a?.attempts[0]?.request?.body ?? null).toBeNull();
		expect(JSON.stringify(a)).not.toContain('payload');

		const on_error = h.make({ capture_body: 'on_error' });
		const ok = await send(on_error, 'e1', { request_body: 'req-ok', response_body: 'res-ok' });
		const failed = await send(on_error, 'e2', { request_body: 'req-bad', response_body: 'res-bad', failed: true });
		expect(JSON.stringify(ok)).not.toContain('res-ok');
		expect(failed?.attempts[0]?.request?.body?.text).toBe('req-bad');
		expect(failed?.attempts[0]?.response?.body?.text).toBe('res-bad');
	});

	it('sends only metadata for binary bodies by default', async () => {
		const inspector = h.make();
		const record = await send(inspector, 'b1', { response_body: PNG, response_headers: { 'content-type': 'image/png' } });
		expect(record?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', binary: true, omitted: 'binary', size: PNG.length, content_type: 'image/png' });
		expect(h.ingest.batches.every(( b ) => !b.multipart)).toBe(true);
	});

	it('detects binary by invalid UTF-8 when the content type does not say', async () => {
		const inspector = h.make();
		const record = await send(inspector, 'b2', { response_body: PNG, response_headers: { 'content-type': 'application/x-custom' } });
		expect(record?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', binary: true, omitted: 'binary' });
	});

	it('uploads binary bodies as multipart parts beside the JSON batch with capture_binary', async () => {
		const inspector = h.make({ capture_binary: true });
		const record = await send(inspector, 'b3', {
			request_body: PNG, request_headers: { 'content-type': 'image/png' },
			response_body: new Uint8Array(PNG), response_headers: { 'content-type': 'image/png' },
		});
		const batch = h.ingest.batches[0];
		expect(batch?.multipart).toBe(true);

		const request_body = record?.attempts[0]?.request?.body;
		const response_body = record?.attempts[0]?.response?.body;
		expect(request_body).toMatchObject({ encoding: 'part', binary: true, size: PNG.length, content_type: 'image/png' });
		expect(response_body?.encoding).toBe('part');
		expect(request_body?.part).not.toBe(response_body?.part);
		expect(batch?.parts.get(request_body?.part ?? '')?.data.equals(PNG)).toBe(true);
		expect(batch?.parts.get(response_body?.part ?? '')?.data.equals(PNG)).toBe(true);
		expect(batch?.parts.get(request_body?.part ?? '')?.content_type).toBe('image/png');
	});

	it('skips binary bodies above max_binary_bytes and counts them as dropped', async () => {
		const inspector = h.make({ capture_binary: true, max_binary_bytes: 4 });
		const record = await send(inspector, 'b4', { response_body: PNG, response_headers: { 'content-type': 'image/png' } });
		expect(record?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', omitted: 'too_large' });
		await inspector.flush();
		expect(inspector.stats().dropped.binary_bodies + h.ingest.batches.reduce(( n, b ) => n + b.envelope.dropped.binary_bodies, 0)).toBeGreaterThanOrEqual(1);
	});

	it('marks streams and form data as unreadable', async () => {
		const inspector = h.make();
		const record = await send(inspector, 's1', { request_body: new FormData(), response_body: { pipe: () => {}, on: () => {} } });
		expect(record?.attempts[0]?.request?.body).toMatchObject({ encoding: 'none', omitted: 'stream' });
		expect(record?.attempts[0]?.response?.body).toMatchObject({ encoding: 'none', omitted: 'stream' });
	});

	it('serializes URLSearchParams and plain objects as text', async () => {
		const inspector = h.make();
		const form = await send(inspector, 'u1', { request_body: new URLSearchParams({ a: '1', b: 'x y' }), request_headers: { 'content-type': 'application/x-www-form-urlencoded' } });
		expect(form?.attempts[0]?.request?.body?.text).toBe('a=1&b=x+y');
		const json = await send(inspector, 'u2', { request_body: { a: [1, 2] } });
		expect(json?.attempts[0]?.request?.body?.text).toBe('{"a":[1,2]}');
	});
});

describe('redaction', () => {
	// `redact_hook` ana thread'e ihtiyaç duyar; bu yüzden bunlar thread içinde çalışır.
	const h = use_harness({ worker_thread: false });

	it('redacts header values, body fields and query parameters when configured', async () => {
		const inspector = h.make({ redact_headers: ['Authorization', 'x-api-key'], redact_fields: ['password', 'token'] });
		const url = 'https://x.test/login?token=abc&keep=1';
		inspector.on_request({ request_id: 'x', method: 'POST', url, headers: { Authorization: 'Bearer s3cret', 'X-Api-Key': 'k', Accept: 'a' }, body: '{"user":"u","password":"p","nested":{"Token":"t"}}' });
		inspector.on_response({ request_id: 'x', status: 200, headers: { 'content-type': 'application/json' }, duration_ms: 1 });
		inspector.on_body({ request_id: 'x', raw_body: '{"token":"zzz","ok":true}' });
		inspector.on_settled({ request_id: 'x', method: 'POST', url, attempts: 1, outcome: 'ok', duration_ms: 1 });
		await inspector.flush();

		const record = h.ingest.latest().get('x');
		expect(record?.url).toBe('https://x.test/login?token=[redacted]&keep=1');
		expect(record?.attempts[0]?.request?.headers).toMatchObject({ authorization: '[redacted]', 'x-api-key': '[redacted]', accept: 'a' });
		expect(JSON.parse(record?.attempts[0]?.request?.body?.text ?? '{}')).toEqual({ user: 'u', password: '[redacted]', nested: { Token: '[redacted]' } });
		expect(JSON.parse(record?.attempts[0]?.response?.body?.text ?? '{}')).toEqual({ token: '[redacted]', ok: true });
	});

	it('sends full data when nothing is configured', async () => {
		const inspector = h.make();
		inspector.on_request({ request_id: 'y', method: 'GET', url: 'https://x.test/?token=abc', headers: { Authorization: 'Bearer s3cret' } });
		inspector.on_settled({ request_id: 'y', method: 'GET', url: 'https://x.test/?token=abc', attempts: 1, outcome: 'ok', duration_ms: 1 });
		await inspector.flush();
		const record = h.ingest.latest().get('y');
		expect(record?.url).toContain('token=abc');
		expect(record?.attempts[0]?.request?.headers).toMatchObject({ authorization: 'Bearer s3cret' });
	});

	it('lets redact_hook mutate or drop records', async () => {
		const inspector = h.make({
			redact_hook: ( record ) => {
				if(record.url.includes('drop')) return false;
				record.labels.seen = 'hook';
				return undefined;
			},
		});
		for(const id of ['keep', 'drop']) {
			const url = `https://x.test/${id}`;
			inspector.on_request({ request_id: id, method: 'GET', url, headers: {} });
			inspector.on_settled({ request_id: id, method: 'GET', url, attempts: 1, outcome: 'ok', duration_ms: 1 });
		}
		await inspector.flush();
		expect([...h.ingest.latest().keys()]).toEqual(['keep']);
		expect(h.ingest.latest().get('keep')?.labels.seen).toBe('hook');
	});
});
