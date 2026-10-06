const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Ajv = require('ajv');
const axios = require('axios');

const { create_inspector, with_labels } = require('../src');
const create_reverse_client_observer = require('../src/adapters/reverse_client');
const instrument_axios = require('../src/adapters/axios');
const schema = require('../schema/ingest.schema.json');

const validate = new Ajv({ strict: false }).compile(schema);

const stub_fetch = () => {
	const original = global.fetch;
	const calls = [];
	global.fetch = async ( url, init ) => {
		calls.push({ url: String(url), init, body: JSON.parse(init.body) });
		return { ok: true, status: 200 };
	};
	return { calls, restore: () => { global.fetch = original; } };
};

const make_inspector = ( config = {} ) => create_inspector({ server_url: 'http://inspector.test', server_key: 'k', batch_size: 100, flush_interval_ms: 60_000, ...config });

const with_server = async ( handler, fn ) => {
	const server = http.createServer(handler);
	await new Promise(( resolve ) => server.listen(0, '127.0.0.1', resolve));
	try {
		await fn(`http://127.0.0.1:${server.address().port}`);
	} finally {
		await new Promise(( resolve ) => server.close(resolve));
	}
};

const sent_events = async ( inspector, calls ) => {
	await inspector.flush();
	return calls.flatMap(( call ) => call.body.events);
};

test('transport /api/ingest e x-inspector-key ile gönderir ve şemaya uyar', async () => {
	const { calls, restore } = stub_fetch();
	const inspector = make_inspector({ service: 'svc' });

	inspector.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test/a', headers: {}, body: undefined });
	inspector.on_settled({ request_id: 'r1', method: 'GET', url: 'https://x.test/a', attempts: 1, outcome: 'ok', duration_ms: 3 });
	await inspector.flush();

	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'http://inspector.test/api/ingest');
	assert.equal(calls[0].init.headers['x-inspector-key'], 'k');
	assert.equal(validate(calls[0].body), true, JSON.stringify(validate.errors));

	await inspector.close();
	restore();
});

test('şema: geçersiz event tipi ve string olmayan label reddedilir', () => {
	assert.equal(validate({ events: [{ type: 'nope', request_id: 'r' }] }), false);
	assert.equal(validate({ events: [{ type: 'request', request_id: 'r', labels: { a: 1 } }] }), false);
	assert.equal(validate({ events: [{ type: 'request' }] }), false);
	assert.equal(validate({}), false);
});

test('label birleşimi: runtime < config.labels < with_labels < payload.labels, değerler string olur', async () => {
	const { calls, restore } = stub_fetch();
	const inspector = make_inspector({ labels: { env: 'cfg', tier: 'cfg', n: 1 } });

	await with_labels({ tier: 'ctx', op: 'ctx' }, async () => {
		inspector.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {}, labels: { op: 'call', empty: '', nothing: null } });
	});

	const [event] = await sent_events(inspector, calls);
	assert.equal(event.labels.env, 'cfg');
	assert.equal(event.labels.tier, 'ctx');
	assert.equal(event.labels.op, 'call');
	assert.equal(event.labels.n, '1');
	assert.equal('empty' in event.labels, false);
	assert.equal('nothing' in event.labels, false);
	assert.equal(typeof event.labels.server_host, 'string');
	assert.equal(event.labels.app_package, '@sqaft/inspector-sdk');

	await inspector.close();
	restore();
});

test('error_details hook u hataya details ekler, fırlatırsa yutulur', async () => {
	const { calls, restore } = stub_fetch();
	const inspector = make_inspector({ error_details: ( err ) => { if(err.boom) throw new Error('x'); return { remaining: err.remaining }; } });

	const err = Object.assign(new Error('e'), { remaining: 2 });
	inspector.on_error({ request_id: 'r1', attempt: 1, phase: 'domain', error: err });
	inspector.on_error({ request_id: 'r2', attempt: 1, phase: 'domain', error: Object.assign(new Error('b'), { boom: true }) });

	const events = await sent_events(inspector, calls);
	assert.deepEqual(events[0].error.details, { remaining: 2 });
	assert.equal(events[1].error.details, undefined);

	await inspector.close();
	restore();
});

test('reverse-client adapter: lifecycle event leri inspector a iletilir', async () => {
	const { calls, restore } = stub_fetch();
	const inspector = make_inspector();
	const observer = create_reverse_client_observer(inspector);

	observer.on_request({ request_id: 'r1', attempt: 1, method: 'GET', url: 'https://x.test', headers: {} });
	observer.on_response({ request_id: 'r1', attempt: 1, status: 200, headers: {}, duration_ms: 1 });
	observer.on_body({ request_id: 'r1', attempt: 1, bytes: 2, parse_ok: true, read_ms: 1, raw_body: '{}' });
	observer.on_retry({ request_id: 'r1', attempt: 1, policy: 'p', stage: 'response', delay_ms: 0, exhausted: false });
	observer.on_error({ request_id: 'r1', attempt: 1, phase: 'network', error: new Error('e') });
	observer.on_settled({ request_id: 'r1', method: 'GET', url: 'https://x.test', attempts: 1, outcome: 'ok', duration_ms: 5 });

	const events = await sent_events(inspector, calls);
	assert.deepEqual(events.map(( e ) => e.type), ['request', 'response', 'body', 'retry', 'error', 'settled']);
	assert.equal(validate({ events }), true, JSON.stringify(validate.errors));

	await inspector.close();
	restore();
});

test('axios adapter: başarılı istek request/response/body/settled üretir, label ları taşır', async () => {
	await with_server(( req, res ) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); }, async ( base ) => {
		const { calls, restore } = stub_fetch();
		const inspector = make_inspector();
		const instance = axios.create({ baseURL: base });
		instrument_axios(instance, inspector, { labels: { svc: 'a' } });

		const res = await with_labels({ op: 'get' }, () => instance.post('/x?y=1', { a: 1 }, { inspector_labels: { call: 'c' } }));
		assert.deepEqual(res.data, { ok: true });

		const events = await sent_events(inspector, calls);
		restore();

		assert.deepEqual(events.map(( e ) => e.type), ['request', 'response', 'body', 'settled']);
		assert.equal(new Set(events.map(( e ) => e.request_id)).size, 1);
		assert.equal(events[0].method, 'POST');
		assert.equal(events[0].url, `${base}/x?y=1`);
		assert.equal(events[0].body, '{"a":1}');
		assert.equal(events[1].status, 200);
		assert.equal(events[2].body, '{"ok":true}');
		assert.equal(events[2].parse_ok, true);
		assert.equal(events[3].outcome, 'ok');
		for(const event of events) {
			assert.equal(event.labels.svc, 'a');
			assert.equal(event.labels.op, 'get');
			assert.equal(event.labels.call, 'c');
		}
		assert.equal(validate({ events }), true, JSON.stringify(validate.errors));

		await inspector.close();
	});
});

test('axios adapter: 500 yanıtı response/body/error(http)/settled(error) üretir', async () => {
	await with_server(( req, res ) => { res.statusCode = 500; res.end('boom'); }, async ( base ) => {
		const { calls, restore } = stub_fetch();
		const inspector = make_inspector();
		const instance = axios.create({ baseURL: base });
		instrument_axios(instance, inspector);

		await assert.rejects(instance.get('/x'));

		const events = await sent_events(inspector, calls);
		restore();

		assert.deepEqual(events.map(( e ) => e.type), ['request', 'response', 'body', 'error', 'settled']);
		assert.equal(events[1].status, 500);
		assert.equal(events[2].body, 'boom');
		assert.equal(events[3].phase, 'http');
		assert.equal(events[4].outcome, 'error');
		assert.equal(validate({ events }), true, JSON.stringify(validate.errors));

		await inspector.close();
	});
});

test('axios adapter: bağlantı hatası error(network) ve settled(error) üretir; dönen fonksiyon interceptor ları kaldırır', async () => {
	const { calls, restore } = stub_fetch();
	const inspector = make_inspector();
	const instance = axios.create({ baseURL: 'http://127.0.0.1:1', timeout: 1000 });
	const eject = instrument_axios(instance, inspector);

	await assert.rejects(instance.get('/x'));
	const events = await sent_events(inspector, calls);
	assert.deepEqual(events.map(( e ) => e.type), ['request', 'error', 'settled']);
	assert.equal(events[1].phase, 'network');

	eject();
	calls.length = 0;
	await assert.rejects(instance.get('/x'));
	assert.deepEqual(await sent_events(inspector, calls), []);

	await inspector.close();
	restore();
});

test('axios adapter: status_as_error=false iken 4xx yanıt settled(ok) kalır, çağıran sınıflandırır', async () => {
	await with_server(( req, res ) => { res.statusCode = 404; res.end('nope'); }, async ( base ) => {
		const { calls, restore } = stub_fetch();
		const inspector = make_inspector();
		const instance = axios.create({ baseURL: base, validateStatus: () => true });
		instrument_axios(instance, inspector, { status_as_error: false });

		const res = await instance.get('/x');
		assert.equal(res.status, 404);

		const events = await sent_events(inspector, calls);
		restore();
		assert.deepEqual(events.map(( e ) => e.type), ['request', 'response', 'body', 'settled']);
		assert.equal(events[3].outcome, 'ok');

		await inspector.close();
	});
});

test('axios adapter: status_as_error varsayılanında validateStatus un kabul ettiği 5xx error(http) üretir', async () => {
	await with_server(( req, res ) => { res.statusCode = 503; res.end('down'); }, async ( base ) => {
		const { calls, restore } = stub_fetch();
		const inspector = make_inspector();
		const instance = axios.create({ baseURL: base, validateStatus: () => true });
		instrument_axios(instance, inspector);

		await instance.get('/x');

		const events = await sent_events(inspector, calls);
		restore();
		assert.deepEqual(events.map(( e ) => e.type), ['request', 'response', 'body', 'error', 'settled']);
		assert.equal(events[3].phase, 'http');
		assert.equal(events[4].outcome, 'error');

		await inspector.close();
	});
});

test('axios adapter: responseType=text iken JSON görünümlü gövde parse_ok=true; observer hatası isteği bozmaz', async () => {
	await with_server(( req, res ) => { res.setHeader('content-type', 'application/json'); res.end('{"a":1}'); }, async ( base ) => {
		const seen = [];
		const observer = {
			on_body: ( payload ) => { seen.push(payload); throw new Error('observer patladı'); },
		};
		const instance = axios.create({ baseURL: base, responseType: 'text', transformResponse: [( data ) => data] });
		const warn = console.error;
		console.error = () => {};
		instrument_axios(instance, observer);

		const res = await instance.get('/x');
		console.error = warn;

		assert.equal(res.data, '{"a":1}');
		assert.equal(seen[0].parse_ok, true);
		assert.equal(seen[0].raw_body, '{"a":1}');
	});
});
