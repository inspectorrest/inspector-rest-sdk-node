#!/usr/bin/env node
'use strict';
// results/<ad>.json (varsayılan latest) -> Markdown tablolar.
//   node report.js [latest] > results/latest.md
const fs = require('node:fs');
const path = require('node:path');
const { aggregate, baseline_for } = require('./lib');

const name = process.argv[2] || 'latest';
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'results', `${name}.json`), 'utf8'));
const agg = aggregate(data);

const f = ( x, d = 1 ) => (x === undefined || x === null || Number.isNaN(x) ? '-' : x.toFixed(d));
const sgn = ( x, d = 1 ) => (x === undefined || x === null || Number.isNaN(x) ? '-' : `${x >= 0 ? '+' : ''}${x.toFixed(d)}`);

const scenario_order = [...new Set(data.runs.map(( r ) => r.scenario))];
const mode_order = ['baseline', 'sdk', 'sdk_no_body', 'sdk_trunc'];
const m = data.meta;

console.log(`Machine: ${m.cpu}, ${m.cpus} cores, ${m.mem_gb} GB, Node ${m.node}, ${m.platform}/${m.arch}; reps: ${m.reps}${m.quick ? ' (quick)' : ''}${m.profile ? `, profile ${m.profile}` : ''}\n`);

for(const group of [...new Set(data.runs.map(( r ) => r.group))]) {
	console.log(`### ${group}\n`);
	console.log('| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | SDK max block CPU ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |');
	console.log('|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|');
	for(const sc of scenario_order.filter(( s ) => data.runs.find(( r ) => r.scenario === s).group === group)) {
		for(const mode of mode_order) {
			const r = agg.get(`${sc}|${mode}`);
			if(!r) continue;
			const b = mode === 'baseline' ? null : baseline_for(agg, sc);
			const has_ev = r.events_expected !== undefined;
			console.log(`| ${sc} | ${mode} | ${f(r.rps, 0)} | ${b ? `${sgn(100 * (r.rps - b.rps) / b.rps)}%` : '-'} | ${f(r.lat_p99_ms)} | ${b ? sgn(r.lat_p99_ms - b.lat_p99_ms) : '-'} | ${f(r.main_cpu_us_per_req)} | ${b ? `${sgn(100 * (r.main_cpu_us_per_req - b.main_cpu_us_per_req) / b.main_cpu_us_per_req)}%` : '-'} | ${has_ev ? f(r.sdk_max_block_ms, 2) : '-'} | ${has_ev ? f(r.sdk_max_block_cpu_ms, 2) : '-'} | ${f(r.rss_peak_mb, 0)} | ${b ? sgn(r.rss_peak_mb - b.rss_peak_mb, 0) : '-'} | ${has_ev ? `${f(r.loss_pct_at_close, 2)}%` : '-'} | ${has_ev ? `${f(r.loss_pct_final, 2)}%` : '-'} | ${has_ev ? `${f(r.dropped_reported, 0)} / ${f(r.dropped_text_bodies, 0)} / ${f(r.dropped_binary_bodies, 0)}` : '-'} |`);
		}
	}
	console.log('');
}

console.log('### ingest side (sdk modes)\n');
console.log('| Scenario | Mode | batches | largest batch (records) | largest batch MB (wire) | wire bytes/request | total wire MB | close() ms |');
console.log('|---|---|--:|--:|--:|--:|--:|--:|');
for(const sc of scenario_order) {
	for(const mode of mode_order.slice(1)) {
		const r = agg.get(`${sc}|${mode}`);
		if(!r || r.events_expected === undefined) continue;
		console.log(`| ${sc} | ${mode} | ${f(r.ingest_batches, 0)} | ${f(r.ingest_max_batch_events, 0)} | ${f(r.ingest_max_batch_mb, 2)} | ${f(r.ingest_wire_bytes_per_req, 0)} | ${f(r.ingest_mb, 1)} | ${f(r.close_ms, 0)} |`);
	}
}
