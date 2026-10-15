const { test } = require('node:test');
const assert = require('node:assert/strict');

const create_transport = require('../src/create_transport');
const { create_inspector } = require('../src');

const next_tick = () => new Promise(( resolve ) => setImmediate(resolve));

const stub_fetch = ( handler ) => {
	const original = global.fetch;
	const calls = [];
	global.fetch = async ( url, init ) => {
		calls.push({ url, init });
		return handler ? handler(url, init) : { ok: true, status: 200 };
	};
	return { calls, restore: () => { global.fetch = original; } };
};

test('push — batch_size dolduğunda flush AYNI tick te çalışmaz, ertelenir', async () => {
	const { calls, restore } = stub_fetch();

	const transport = create_transport({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 5, flush_interval_ms: 10_000 });

	for(let i = 0; i < 5; i += 1) transport.push({ type: 'request', ts: Date.now() });

	// Aynı senkron akışta (henüz bir tick geçmeden) fetch çağrılmamış olmalı — bu, hot
	// path'teki bir push çağrısının JSON.stringify + fetch'i kendi call stack'inde
	// yapmadığının kanıtı.
	assert.equal(calls.length, 0);

	await next_tick();

	assert.equal(calls.length, 1);
	const body = JSON.parse(calls[0].init.body);
	assert.equal(body.events.length, 5);

	await transport.close();
	restore();
});

test('push — üst üste birden fazla batch_size aşımı tek flush\'a katlanır', async () => {
	const { calls, restore } = stub_fetch();

	const transport = create_transport({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 3, flush_interval_ms: 10_000 });

	for(let i = 0; i < 7; i += 1) transport.push({ type: 'request', ts: Date.now() });
	assert.equal(calls.length, 0);

	await next_tick();

	// flush çağrıldığında queue'daki TÜM event'leri (7) tek batch'te gönderir;
	// setImmediate'in kendisi tekrar tekrar planlanmaz (immediate_scheduled guard'ı).
	assert.equal(calls.length, 1);
	assert.equal(JSON.parse(calls[0].init.body).events.length, 7);

	await transport.close();
	restore();
});

test('inspector — max_body_bytes verilmezse gövde kırpılmadan gider (mevcut davranış)', async () => {
	const { calls, restore } = stub_fetch();

	const observer = create_inspector({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 1, flush_interval_ms: 10_000 });
	observer.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {}, body: 'x'.repeat(50) });

	await next_tick();

	const event = JSON.parse(calls[0].init.body).events[0];
	assert.equal(event.body.length, 50);
	assert.equal(event.body_truncated, undefined);

	await observer.close();
	restore();
});

test('inspector — max_body_bytes verilirse istek/yanıt gövdesi kırpılır', async () => {
	const { calls, restore } = stub_fetch();

	const observer = create_inspector({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 2, flush_interval_ms: 10_000, max_body_bytes: 10 });
	observer.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {}, body: 'x'.repeat(50) });
	observer.on_body({ request_id: 'r1', attempt: 1, bytes: 50, parse_ok: true, read_ms: 3, raw_body: 'y'.repeat(50) });

	await next_tick();

	const [ request_event, body_event ] = JSON.parse(calls[0].init.body).events;
	assert.equal(request_event.body.length, 10);
	assert.equal(request_event.body_truncated, true);
	assert.equal(body_event.body.length, 10);
	assert.equal(body_event.body_truncated, true);
	assert.equal(body_event.read_ms, 3);

	await observer.close();
	restore();
});

test('flush — kalıcı 4xx cevabında batch tekrar denenmez, dropped olarak bildirilir', async () => {
	const statuses = [400, 200];
	const { calls, restore } = stub_fetch(() => ({ ok: statuses[0] === 200, status: statuses.shift() }));
	const warn = console.warn;
	console.warn = () => {};

	const transport = create_transport({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 100, flush_interval_ms: 10_000 });
	transport.push({ type: 'request', request_id: 'a', ts: 1 });
	transport.push({ type: 'request', request_id: 'b', ts: 2 });
	await transport.flush();

	transport.push({ type: 'request', request_id: 'c', ts: 3 });
	await transport.flush();

	console.warn = warn;
	assert.equal(calls.length, 2);
	const second = JSON.parse(calls[1].init.body);
	assert.deepEqual(second.events.map(( e ) => e.request_id), ['c']);
	assert.equal(second.dropped, 2);

	await transport.close();
	restore();
});

test('flush — 5xx cevabında batch kuyruğa geri konur', async () => {
	const statuses = [503, 200];
	const { calls, restore } = stub_fetch(() => ({ ok: statuses[0] === 200, status: statuses.shift() }));

	const transport = create_transport({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 100, flush_interval_ms: 10_000 });
	transport.push({ type: 'request', request_id: 'a', ts: 1 });
	await transport.flush();
	await transport.flush();

	assert.equal(calls.length, 2);
	assert.deepEqual(JSON.parse(calls[1].init.body).events.map(( e ) => e.request_id), ['a']);

	await transport.close();
	restore();
});

test('server_url verilmezse varsayılan https://api.inspector.rest/api/ingest kullanılır', async () => {
	const { calls, restore } = stub_fetch();

	const transport = create_transport({ server_key: 'irk_test', batch_size: 100, flush_interval_ms: 10_000 });
	transport.push({ type: 'request', request_id: 'a', ts: 1 });
	await transport.flush();

	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'https://api.inspector.rest/api/ingest');
	assert.equal(calls[0].init.headers['x-inspector-key'], 'irk_test');

	await transport.close();
	restore();
});

test('inspector — server_url verilmezse varsayılan adrese gider, boş string de varsayılana düşer', async () => {
	const { calls, restore } = stub_fetch();

	for(const config of [ {}, { server_url: '' }, { server_url: undefined } ]) {
		const observer = create_inspector({ server_key: 'irk_test', batch_size: 100, flush_interval_ms: 10_000, ...config });
		observer.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {} });
		await observer.close();
	}

	assert.deepEqual(calls.map(( call ) => call.url), Array(3).fill('https://api.inspector.rest/api/ingest'));

	restore();
});

test('server_url verilirse varsayılan yerine o kullanılır', async () => {
	const { calls, restore } = stub_fetch();

	const transport = create_transport({ server_url: 'http://localhost:4000', server_key: 'irk_test', batch_size: 100, flush_interval_ms: 10_000 });
	transport.push({ type: 'request', request_id: 'a', ts: 1 });
	await transport.flush();

	assert.equal(calls[0].url, 'http://localhost:4000/api/ingest');

	await transport.close();
	restore();
});

test('server_key yoksa gönderim kapalıdır: fetch çağrılmaz, bir kez uyarılır, hata fırlatılmaz', async () => {
	const { calls, restore } = stub_fetch();
	const warnings = [];
	const warn = console.warn;
	console.warn = ( ...args ) => warnings.push(args.join(' '));

	for(const config of [ {}, { server_key: '' } ]) {
		const observer = create_inspector({ batch_size: 1, flush_interval_ms: 10, ...config });
		observer.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {} });
		observer.on_settled({ request_id: 'r1', method: 'GET', url: 'https://x.test', attempts: 1, outcome: 'ok', duration_ms: 1 });
		await next_tick();
		await observer.flush();
		await observer.close();
	}

	console.warn = warn;
	assert.equal(calls.length, 0);
	assert.equal(warnings.length, 2);
	assert.match(warnings[0], /server_key/);

	restore();
});
