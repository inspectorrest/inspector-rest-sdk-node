'use strict';
// Load generator = the MEASURED process. Runs one scenario/mode and writes one JSON line last.
// run_all.js starts it as a new process for every (scenario, mode) (so RSS/CPU stay isolated).
const http = require('node:http');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const axios = require('axios');
const { setup } = require('./sdk_adapter');

const { values: a } = parseArgs({
	options: {
		mode: { type: 'string' },              // baseline | sdk | sdk_no_body | sdk_trunc
		size: { type: 'string', default: 'small' }, // small | medium | large | err
		c: { type: 'string', default: '50' },
		n: { type: 'string', default: '20000' },
		warmup: { type: 'string' },
		method: { type: 'string', default: 'get' },
		req_kb: { type: 'string', default: '0' }, // size of the POST request body (a JSON object)
		target: { type: 'string', default: '19001' },
		ingest: { type: 'string', default: '19002' },
		sdk_port: { type: 'string' },           // port the SDK sends to (a closed port for outage)
	},
});

const MODE = a.mode;
const C = Number(a.c);
const N = Number(a.n);
const WARMUP = a.warmup !== undefined ? Number(a.warmup) : Math.min(2000, Math.max(100, Math.floor(N / 5)));
const RES = 10; // monitorEventLoopDelay resolution (ms); the recorded value includes this floor, which is subtracted

const sleep = ( ms ) => new Promise(( r ) => setTimeout(r, ms));

const ingest_call = ( method, path ) => new Promise(( resolve, reject ) => {
	const req = http.request({ host: '127.0.0.1', port: Number(a.ingest), method, path, agent: false }, ( res ) => {
		let data = '';
		res.on('data', ( c ) => { data += c; });
		res.on('end', () => resolve(data));
	});
	req.on('error', reject);
	req.end();
});
const ingest_stats = async () => JSON.parse(await ingest_call('GET', '/__stats'));

const percentile = ( sorted, p ) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

const main = async () => {
	const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
	const instance = axios.create({ baseURL: `http://127.0.0.1:${a.target}`, httpAgent: agent, timeout: 60_000 });

	const sdk = setup(MODE, {
		axios_instance: instance,
		server_url: `http://127.0.0.1:${a.sdk_port || a.ingest}`,
	});

	const path = `/${a.size}`;
	const post_body = Number(a.req_kb) > 0
		? { rows: Array.from({ length: Math.ceil(Number(a.req_kb) * 1024 / 90) }, ( _, i ) => ({ id: i, name: `row ${i}`, note: 'lorem ipsum dolor sit amet' })) }
		: undefined;
	const is_post = a.method === 'post';
	let errors = 0;

	const one = () => (is_post ? instance.post(path, post_body) : instance.get(path));

	const run = async ( total, conc, lat ) => {
		let next = 0;
		await Promise.all(Array.from({ length: conc }, async () => {
			for(;;) {
				const i = next++;
				if(i >= total) return;
				const t = performance.now();
				try { await one(); } catch { errors++; }
				if(lat) lat[i] = performance.now() - t;
			}
		}));
	};

	// Events are accounted over the WHOLE run (warm-up + measurement): the ingest counters are
	// reset only here, once, so events and `dropped` counters left over from the warm-up do not
	// leak into the measurement window and distort the numbers.
	await ingest_call('POST', '/__reset');

	if(process.env.BENCH_TRACE && sdk) {
		setInterval(() => {
			const m = process.memoryUsage();
			const st = sdk.stats();
			console.error(`trace rss=${(m.rss / 1048576).toFixed(0)} heap=${(m.heapUsed / 1048576).toFixed(0)} ext=${(m.external / 1048576).toFixed(0)} ab=${(m.arrayBuffers / 1048576).toFixed(0)} held=${(st.held_bytes / 1048576).toFixed(1)} queued=${st.queued_records} inflight=${st.in_flight} level=${st.shed_level}`);
		}, 500).unref();
	}

	// --- Warm-up
	await run(WARMUP, C);
	if(sdk) {
		await sdk.flush();
		// Wait until the warm-up events have reached ingest (the counter has not changed for 1 s).
		let prev = -1;
		let stable = 0;
		for(let i = 0; i < 40 && stable < 4; i++) {
			await sleep(250);
			const s = await ingest_stats().catch(() => ({ events: 0 }));
			stable = s.events === prev ? stable + 1 : 0;
			prev = s.events;
		}
	}
	errors = 0;
	if(global.gc) global.gc();
	await sleep(100);

	// --- Measurement
	const rss_before = process.memoryUsage().rss;
	const lat = new Float64Array(N);
	const eld = monitorEventLoopDelay({ resolution: RES });
	eld.enable();
	const cpu0 = process.cpuUsage();
	const thread0 = process.threadCpuUsage();
	const t0 = performance.now();

	await run(N, C, lat);

	const t1 = performance.now();
	const cpu_req = process.cpuUsage(cpu0);
	const thread_req = process.threadCpuUsage(thread0);
	const rss_after_req = process.memoryUsage().rss;

	let close_ms = 0;
	if(sdk) {
		const c0 = performance.now();
		await sdk.close();
		close_ms = performance.now() - c0;
	}
	const cpu_total = process.cpuUsage(cpu0);
	const sdk_stats = sdk ? sdk.stats() : null;
	eld.disable();

	let at_close = null;
	let final = null;
	if(sdk) {
		at_close = await ingest_stats().catch(() => null);
		// Wait for events that arrive late after close() (flushes rescheduled by a timer).
		let prev = at_close ? at_close.events : -1;
		let stable = 0;
		for(let i = 0; i < 24 && stable < 4; i++) {
			await sleep(250);
			const s = await ingest_stats().catch(() => null);
			if(!s) break;
			stable = s.events === prev ? stable + 1 : 0;
			prev = s.events;
			final = s;
		}
		final = final || at_close;
	}

	const sorted = Float64Array.from(lat).sort();
	const dur_s = (t1 - t0) / 1000;
	const ms = ( ns ) => Math.max(0, ns / 1e6 - RES);
	const expected = sdk ? (N + WARMUP) : 0; // one record per request, warm-up included

	const out = {
		mode: MODE, size: a.size, warmup: WARMUP, c: C, n: N, method: a.method, req_kb: Number(a.req_kb),
		duration_s: dur_s,
		rps: N / dur_s,
		lat_p50_ms: percentile(sorted, 0.5),
		lat_p99_ms: percentile(sorted, 0.99),
		lat_max_ms: sorted[sorted.length - 1],
		eld_mean_ms: ms(eld.mean),
		eld_p99_ms: ms(eld.percentile(99)),
		eld_max_ms: ms(eld.max),
		cpu_req_ms: (cpu_req.user + cpu_req.system) / 1000,
		cpu_total_ms: (cpu_total.user + cpu_total.system) / 1000,
		cpu_us_per_req: (cpu_total.user + cpu_total.system) / N,
		// Main thread only (libuv pool threads, e.g. compression, excluded).
		main_cpu_us_per_req: (thread_req.user + thread_req.system) / N,
		rss_before_mb: rss_before / 1048576,
		rss_after_req_mb: rss_after_req / 1048576,
		rss_peak_mb: process.resourceUsage().maxRSS / 1024, // KB -> MB
		heap_used_mb: process.memoryUsage().heapUsed / 1048576,
		errors,
		close_ms,
	};

	if(sdk) {
		const recv_close = at_close ? at_close.events : 0;
		const recv_final = final ? final.events : 0;
		Object.assign(out, {
			events_expected: expected,
			events_at_close: recv_close,
			events_final: recv_final,
			dropped_reported: final ? final.dropped : 0,
			dropped_text_bodies: final ? final.dropped_text_bodies : 0,
			dropped_binary_bodies: final ? final.dropped_binary_bodies : 0,
			// The SDK's own view (longest synchronous stretch it ran on the application thread): wall clock
			// (the gate uses it) and the thread CPU time of the same slices (informational).
			sdk_max_block_ms: sdk_stats ? sdk_stats.max_block_ms : 0,
			sdk_max_block_cpu_ms: sdk_stats ? sdk_stats.max_block_cpu_ms : 0,
			sdk_shed_level: sdk_stats ? sdk_stats.shed_level : 0,
			sdk_send_failures: sdk_stats ? sdk_stats.send_failures : 0,
			// Loss: expected - arrived. `unreported` = loss that not even the dropped counter explains.
			loss_pct_at_close: 100 * (1 - recv_close / expected),
			loss_pct_final: 100 * (1 - recv_final / expected),
			unreported_loss: Math.max(0, expected - recv_final - (final ? final.dropped : 0)),
			ingest_batches: final ? final.requests : 0,
			ingest_mb: final ? final.bytes / 1048576 : 0,
			ingest_wire_bytes_per_req: final ? final.bytes / (N + WARMUP) : 0,
			ingest_max_batch_events: final ? final.max_batch_events : 0,
			ingest_max_batch_mb: final ? final.max_batch_bytes / 1048576 : 0,
			ingest_in_progress: final ? final.in_progress : 0,
			ingest_bad_key: final ? final.bad_key : 0,
		});
	}

	process.stdout.write(`\n${JSON.stringify(out)}\n`);
	process.exit(0);
};

main().catch(( err ) => { console.error('LOAD ERROR', err); process.exit(1); });
