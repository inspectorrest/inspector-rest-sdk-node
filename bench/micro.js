#!/usr/bin/env node
'use strict';
// Micro measurement (no network, axios with a mock adapter): main-thread CPU time per request.
//   hot   = what the application pays on its request path (adapter + lifecycle events)
//   total = hot + the SDK's own serialization slices (here the worker thread is off, so on the
//           main thread; compression in the libuv pool, sending faked)
//
//   node --expose-gc micro.js [bodyKB=1] [iterations=20000]
const axios = require('axios');
const { performance } = require('node:perf_hooks');
const { load_sdk, sdk_config } = require('./sdk_adapter');
const { make_body } = require('./bodies');

const BODY_KB = Number(process.argv[2] || 1);
const N = Number(process.argv[3] || 20000);
const body = make_body(BODY_KB * 1024).toString();

const real_fetch = globalThis.fetch;
globalThis.fetch = async () => new Response('{"accepted":0,"rejected":[]}', { status: 200 });

const mock_instance = () => axios.create({
	baseURL: 'http://mock.local',
	adapter: async ( config ) => ({
		data: body, status: 200, statusText: 'OK',
		headers: { 'content-type': 'application/json', 'content-length': String(body.length), date: new Date().toUTCString(), server: 'bench' },
		config, request: {},
	}),
});

const thread_us = () => { const u = process.threadCpuUsage(); return u.user + u.system; };
const sleep = ( ms ) => new Promise(( r ) => setTimeout(r, ms));

const run = async ( instance, n ) => {
	for(let i = 0; i < n; i++) await instance.get('/small', { headers: { authorization: 'Bearer x' } });
};

const measure = async ( label, setup ) => {
	const { create_inspector, instrument_axios } = load_sdk();
	const instance = mock_instance();
	let inspector = null;
	if(setup) {
		inspector = create_inspector(sdk_config('sdk', 'http://127.0.0.1:1', { flush_interval_ms: 3_600_000, worker_thread: false, ...setup }));
		instrument_axios(instance, inspector);
	}
	await run(instance, 3000);
	if(inspector) await inspector.flush();
	global.gc?.();

	const t0 = thread_us();
	await run(instance, N);
	const hot = (thread_us() - t0) / N;
	let total = hot;
	if(inspector) {
		const t1 = thread_us();
		await inspector.flush();
		total = hot + (thread_us() - t1) / N;
		await inspector.close();
	}
	console.log(`${label.padEnd(22)} hot ${hot.toFixed(2).padStart(7)} us/req   hot+serialize ${total.toFixed(2).padStart(7)} us/req`);
	return { hot, total };
};

(async () => {
	console.log(`body ${BODY_KB} KB, ${N} requests`);
	const base = await measure('baseline', null);
	const sdk = await measure('sdk', {});
	await measure('sdk capture_body=never', { capture_body: 'never' });
	console.log(`overhead: hot +${(sdk.hot - base.hot).toFixed(2)} us, hot+serialize on the main thread +${(sdk.total - base.hot).toFixed(2)} us per request`);
	globalThis.fetch = real_fetch;
})();
