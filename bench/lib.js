'use strict';
// report.js ve check.js'in ortak yardımcıları: tekrarların medyanı, baseline eşleştirme.

const median = ( arr ) => {
	const s = arr.filter(( x ) => typeof x === 'number' && !Number.isNaN(x)).sort(( a, b ) => a - b);
	return s.length ? s[Math.floor(s.length / 2)] : undefined;
};

// (senaryo, mod) başına tekrarların medyanı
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

// Yavaş ingest senaryolarının baseline'ı, gecikmesiz (`_d0`) aynı senaryodur.
const baseline_for = ( agg, scenario ) => agg.get(`${scenario}|baseline`) || agg.get(`${scenario.replace(/_d\d+$/, '_d0')}|baseline`);

module.exports = { median, aggregate, baseline_for };
