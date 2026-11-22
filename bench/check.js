#!/usr/bin/env node
'use strict';
// Benchmark kapısı (CI): her senaryoyu baseline'ıyla karşılaştırır ve thresholds.json içindeki
// bir limit aşılırsa başarısız olur. `spec` değerleri SPEC bölüm 3.1 hedefleridir, `limit`
// değerleri uygulananlardır; spec değerinden gevşek bir limit bilinen açık olarak raporlanır.
//   node check.js [results-name] [--strict]     (--strict spec değerlerini uygular)
const fs = require('node:fs');
const path = require('node:path');
const { aggregate, baseline_for } = require('./lib');

const name = process.argv.find(( a, i ) => i >= 2 && !a.startsWith('--')) || 'latest';
const strict = process.argv.includes('--strict');
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'results', `${name}.json`), 'utf8'));
const t = JSON.parse(fs.readFileSync(path.join(__dirname, 'thresholds.json'), 'utf8'));
const agg = aggregate(data);

const limit_of = ( c ) => (strict ? c.spec : c.limit);
const failures = [];
const gaps = [];
const rows = [];

const check = ( scenario, label, value, c, unit ) => {
	if(value === undefined || Number.isNaN(value)) return;
	const limit = limit_of(c);
	const ok = value <= limit;
	rows.push(`| ${scenario} | ${label} | ${value.toFixed(2)}${unit} | ${c.spec}${unit} | ${limit}${unit} | ${ok ? 'ok' : 'FAIL'}${ok && value > c.spec ? ' (spec target missed)' : ''} |`);
	if(!ok) failures.push(`${scenario}: ${label} ${value.toFixed(2)}${unit} > ${limit}${unit}`);
	else if(value > c.spec) gaps.push(`${scenario}: ${label} ${value.toFixed(2)}${unit} (spec target ${c.spec}${unit})`);
};

for(const [key, r] of agg) {
	if(!key.endsWith('|sdk')) continue;
	const scenario = r.scenario;
	const b = baseline_for(agg, scenario);
	const small = r.size === 'small' && r.req_kb === 0;

	check(scenario, 'SDK-caused event-loop block', r.sdk_max_block_ms, t.any.sdk_block_ms, ' ms');

	if(b) {
		const loss = 100 * (b.rps - r.rps) / b.rps;
		check(scenario, 'req/s loss', Math.max(0, loss), small ? t.small.rps_loss_pct : t.any.rps_loss_pct, '%');
		// p99 under the saturated 500-connection ceiling runs is dominated by queueing noise.
		if(small && r.group === 'main') check(scenario, 'p99 increase', Math.max(0, r.lat_p99_ms - b.lat_p99_ms), t.small.p99_increase_ms, ' ms');
		check(scenario, 'memory above baseline', Math.max(0, r.rss_peak_mb - b.rss_peak_mb), t.any.memory_extra_mb, ' MB');
	}

	const outage = r.sdk_dead === true;
	if(!outage && r.events_expected !== undefined) {
		// Gövdeler yük altında bırakılabilir (sayılır), kayıtlar ulaşmalıdır.
		const lost_records = Math.max(0, r.events_expected - r.events_at_close - (r.dropped_reported || 0));
		check(scenario, 'records lost at close() (ingest reachable)', lost_records, t.loss.records_when_ingest_reachable, '');
	}
}

console.log(`Benchmark gate (${strict ? 'spec targets' : 'enforced limits'}) for results/${name}.json\n`);
console.log('| Scenario | Check | Measured | SPEC target | Enforced limit | Result |');
console.log('|---|---|--:|--:|--:|---|');
console.log(rows.join('\n'));

// Bilgi (kapıya girmez): aynı dilimlerin thread CPU süresi. Duvar saatiyle arasındaki fark, işletim
// sisteminin thread'i çalıştırmadığı ya da GC'nin aldığı süredir.
const cpu_rows = [...agg].filter(([key, r]) => key.endsWith('|sdk') && r.sdk_max_block_cpu_ms !== undefined)
	.map(([, r]) => `| ${r.scenario} | ${r.sdk_max_block_ms.toFixed(2)} ms | ${r.sdk_max_block_cpu_ms.toFixed(2)} ms |`);
if(cpu_rows.length) {
	console.log('\nSDK block, informational (the gate uses the wall-clock column):\n');
	console.log('| Scenario | Wall clock | Thread CPU |');
	console.log('|---|--:|--:|');
	console.log(cpu_rows.join('\n'));
}

if(gaps.length) console.log(`\nKnown gaps against the SPEC targets:\n${gaps.map(( g ) => `- ${g}`).join('\n')}`);
if(failures.length) {
	console.error(`\nFAILED:\n${failures.map(( f ) => `- ${f}`).join('\n')}`);
	process.exit(1);
}
console.log('\nPASSED');
