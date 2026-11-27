#!/usr/bin/env node
'use strict';
// Orchestrator: starts the target and ingest servers as separate processes, runs load.js in a
// NEW process for every (scenario, mode) and writes the results to results/latest.json.
//
//   node run_all.js                     # every scenario (~6-8 min)
//   node run_all.js --only main,ceiling # groups: main, ceiling, post, error, outage
//   node run_all.js --quick             # request counts /10 (smoke test)
//   node run_all.js --reps 2            # every run twice (report.js takes the median)
//   SDK_PATH=/path/to/new-sdk node run_all.js
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { parseArgs } = require('node:util');

const { values: args } = parseArgs({
	options: {
		only: { type: 'string' },
		quick: { type: 'boolean', default: false },
		reps: { type: 'string', default: '1' },
		out: { type: 'string', default: 'latest' },
		n: { type: 'string' },
		profile: { type: 'string' },
	},
});

const TARGET_PORT = 19001;
const INGEST_PORT = 19002;
const DEAD_PORT = 19999; // port nobody listens on, where the SDK sends in the outage scenario
const DIR = __dirname;
const RESULTS = path.join(DIR, 'results');
fs.mkdirSync(RESULTS, { recursive: true });

const N = { small: 30000, medium: 10000, large: 1500 };
const MAIN_MODES = ['baseline', 'sdk', 'sdk_no_body'];

const scenarios = [];
for(const size of ['small', 'medium', 'large']) {
	for(const c of [50, 200]) {
		scenarios.push({
			group: 'main', name: `${size}_c${c}`, size, c, n: N[size],
			modes: c === 50 ? [...MAIN_MODES, 'sdk_trunc'] : MAIN_MODES,
		});
	}
}
// Sending ceiling: small body, high concurrency, highest rate; variable ingest delay.
scenarios.push({ group: 'ceiling', name: 'ceiling_small_d0', size: 'small', c: 500, n: 60000, modes: ['baseline', 'sdk'], ingest_delay_ms: 0 });
scenarios.push({ group: 'ceiling', name: 'ceiling_small_d50', size: 'small', c: 500, n: 60000, modes: ['sdk'], ingest_delay_ms: 50 });
scenarios.push({ group: 'ceiling', name: 'ceiling_small_d200', size: 'small', c: 500, n: 60000, modes: ['sdk'], ingest_delay_ms: 200 });
scenarios.push({ group: 'ceiling', name: 'ceiling_medium_d200', size: 'medium', c: 200, n: 15000, modes: ['baseline', 'sdk'], ingest_delay_ms: 200 });
scenarios.push({ group: 'post', name: 'post100kb_small', size: 'small', c: 50, n: 8000, method: 'post', req_kb: 100, modes: MAIN_MODES });
scenarios.push({ group: 'error', name: 'http500_small', size: 'err', c: 50, n: 20000, modes: ['baseline', 'sdk'] });
scenarios.push({ group: 'outage', name: 'outage_medium', size: 'medium', c: 50, n: 8000, modes: ['sdk'], sdk_port: DEAD_PORT });
scenarios.push({ group: 'outage', name: 'outage_large', size: 'large', c: 50, n: 2500, modes: ['sdk'], sdk_port: DEAD_PORT });

// `--profile ci`: reduced set used by `npm run bench` and the GitHub Actions workflow (about 3 minutes with 3 repetitions).
if(args.profile === 'ci') {
	const keep = new Map([
		['small_c50', 15000], ['medium_c50', 3000], ['large_c50', 500], ['post100kb_small', 3000],
		['ceiling_small_d200', 20000], ['outage_medium', 3000],
	]);
	scenarios.length = 0;
	scenarios.push(
		{ group: 'main', name: 'small_c50', size: 'small', c: 50, n: keep.get('small_c50'), modes: ['baseline', 'sdk'] },
		{ group: 'main', name: 'medium_c50', size: 'medium', c: 50, n: keep.get('medium_c50'), modes: ['baseline', 'sdk'] },
		{ group: 'main', name: 'large_c50', size: 'large', c: 50, n: keep.get('large_c50'), modes: ['baseline', 'sdk'] },
		{ group: 'ceiling', name: 'ceiling_small_d0', size: 'small', c: 200, n: keep.get('ceiling_small_d200'), modes: ['baseline'], ingest_delay_ms: 0 },
		{ group: 'ceiling', name: 'ceiling_small_d200', size: 'small', c: 200, n: keep.get('ceiling_small_d200'), modes: ['sdk'], ingest_delay_ms: 200 },
		{ group: 'post', name: 'post100kb_small', size: 'small', c: 50, n: keep.get('post100kb_small'), method: 'post', req_kb: 100, modes: ['baseline', 'sdk'] },
		{ group: 'outage', name: 'outage_medium', size: 'medium', c: 50, n: keep.get('outage_medium'), modes: ['sdk'], sdk_port: DEAD_PORT },
	);
}

const only = args.only ? new Set(args.only.split(',')) : null;
const selected = scenarios.filter(( s ) => !only || only.has(s.group) || only.has(s.name));

const spawn_server = ( file, ready_re, env = {} ) => new Promise(( resolve, reject ) => {
	const child = spawn(process.execPath, [path.join(DIR, file)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
	child.stdout.on('data', ( d ) => { if(ready_re.test(String(d))) resolve(child); });
	child.on('exit', ( code ) => reject(new Error(`${file} exited ${code}`)));
});

const ingest_post = ( p ) => new Promise(( resolve, reject ) => {
	const req = http.request({ host: '127.0.0.1', port: INGEST_PORT, method: 'POST', path: p, agent: false }, ( res ) => { res.resume(); res.on('end', resolve); });
	req.on('error', reject);
	req.end();
});

const run_load = ( s, mode ) => new Promise(( resolve ) => {
	const argv = [
		'--expose-gc', path.join(DIR, 'load.js'),
		'--mode', mode, '--size', s.size, '--c', String(s.c),
		'--n', String(args.n ? Number(args.n) : args.quick ? Math.max(200, Math.floor(s.n / 10)) : s.n),
		'--target', String(TARGET_PORT), '--ingest', String(INGEST_PORT),
		'--method', s.method || 'get', '--req_kb', String(s.req_kb || 0),
	];
	if(s.sdk_port) argv.push('--sdk_port', String(s.sdk_port));
	execFile(process.execPath, argv, { timeout: 240_000, maxBuffer: 64 * 1024 * 1024 }, ( err, stdout, stderr ) => {
		if(err) return resolve({ error: String(err.message).slice(0, 500), stderr: String(stderr).slice(-500) });
		const last = String(stdout).trim().split('\n').pop();
		try {
			const result = JSON.parse(last);
			const warns = String(stderr).split('\n').filter(( l ) => l.includes('[inspector]'));
			if(warns.length) { result.sdk_warn_count = warns.length; result.sdk_warn_sample = warns[0].slice(0, 200); }
			resolve(result);
		} catch { resolve({ error: 'parse', stdout: String(stdout).slice(-300), stderr: String(stderr).slice(-300) }); }
	});
});

const main = async () => {
	const target = await spawn_server('target_server.js', /target ready/, { TARGET_PORT: String(TARGET_PORT) });
	const ingest = await spawn_server('ingest_server.js', /ingest ready/, { INGEST_PORT: String(INGEST_PORT) });
	const cleanup = () => { target.removeAllListeners('exit'); ingest.removeAllListeners('exit'); target.kill(); ingest.kill(); };
	process.on('SIGINT', () => { cleanup(); process.exit(130); });

	const runs = [];
	const reps = Number(args.reps);
	const started = Date.now();
	const save = () => fs.writeFileSync(path.join(RESULTS, `${args.out}.json`), JSON.stringify({
		meta: {
			node: process.version, platform: process.platform, arch: process.arch,
			cpu: require('node:os').cpus()[0].model, cpus: require('node:os').cpus().length,
			mem_gb: Math.round(require('node:os').totalmem() / 2 ** 30),
			sdk_path: require('./sdk_adapter').SDK_PATH, quick: args.quick, profile: args.profile, reps,
			started: new Date(started).toISOString(),
		},
		runs,
	}, null, 2));

	try {
		for(const s of selected) {
			for(let rep = 0; rep < reps; rep++) {
				for(const mode of s.modes) {
					await ingest_post(`/__config?delay_ms=${s.ingest_delay_ms || 0}`);
					const t = Date.now();
					const r = await run_load(s, mode);
					runs.push({ group: s.group, scenario: s.name, mode, rep, ingest_delay_ms: s.ingest_delay_ms || 0, sdk_dead: Boolean(s.sdk_port), ...r });
					const brief = r.error ? `HATA ${r.error}` : `${r.rps.toFixed(0)} rps, p99 ${r.lat_p99_ms.toFixed(1)} ms, kayip ${r.loss_pct_final !== undefined ? r.loss_pct_final.toFixed(2) + '%' : '-'}`;
					console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${s.name} ${mode} (${((Date.now() - t) / 1000).toFixed(1)}s): ${brief}`);
					save();
				}
			}
		}
	} finally {
		await ingest_post('/__config?delay_ms=0').catch(() => {});
		cleanup();
	}
	console.log(`Toplam: ${((Date.now() - started) / 1000).toFixed(0)} s -> results/${args.out}.json`);
};

main().catch(( err ) => { console.error(err); process.exit(1); });
