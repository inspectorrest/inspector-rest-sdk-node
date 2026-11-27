'use strict';
// Shared helpers of report.js and check.js: median of the repetitions, baseline matching.

const median = ( arr ) => {
	const s = arr.filter(( x ) => typeof x === 'number' && !Number.isNaN(x)).sort(( a, b ) => a - b);
	return s.length ? s[Math.floor(s.length / 2)] : undefined;
};

// median of the repetitions per (scenario, mode)
const aggregate = ( data ) => {
	const grouped = new Map();
	for(const r of data.runs) {
		if(r.error) { console.error(`WARNING: ${r.scenario} ${r.mode}: ${r.error}`); continue; }
		const key = `${r.scenario}|${r.mode}`;
		if(!grouped.has(key)) grouped.set(key, []);
		grouped.get(key).push(r);
	}
	const agg = new Map();
	for(const [key, list] of grouped) {
		const out = { ...list[0], reps: list.length };
		for(const k of Object.keys(list[0])) if(typeof list[0][k] === 'number') out[k] = median(list.map(( r ) => r[k]));
		agg.set(key, out);
	}
	return agg;
};

// The baseline of a slow-ingest scenario is the same scenario without delay (`_d0`).
const baseline_for = ( agg, scenario ) => agg.get(`${scenario}|baseline`) || agg.get(`${scenario.replace(/_d\d+$/, '_d0')}|baseline`);

module.exports = { median, aggregate, baseline_for };
