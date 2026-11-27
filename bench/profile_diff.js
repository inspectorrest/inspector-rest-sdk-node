// node profile_diff.js sdk.cpuprofile baseline.cpuprofile  -> self-time difference per function (ms), (idle) excluded
const fs = require('node:fs');
const load = ( f ) => {
	const p = JSON.parse(fs.readFileSync(f, 'utf8'));
	const byId = new Map(p.nodes.map(( n ) => [n.id, n]));
	const m = new Map();
	p.samples.forEach(( id, i ) => {
		const cf = byId.get(id).callFrame;
		if(cf.functionName === '(idle)') return;
		const u = (cf.url || '').replace(/^.*\/(dist\/src|node_modules)\//, '$1/').replace(/^file:\/\//, '');
		const k = `${cf.functionName || '(anon)'}  ${u.split('/').slice(-2).join('/')}:${cf.lineNumber + 1}`;
		m.set(k, (m.get(k) || 0) + (p.timeDeltas[i] || 0) / 1000);
	});
	return m;
};
const a = load(process.argv[2]); const b = load(process.argv[3]);
const keys = new Set([...a.keys(), ...b.keys()]);
const rows = [...keys].map(( k ) => [k, (a.get(k) || 0) - (b.get(k) || 0), a.get(k) || 0, b.get(k) || 0]).sort(( x, y ) => y[1] - x[1]);
const tot = ( m ) => [...m.values()].reduce(( x, y ) => x + y, 0);
console.log(`aktif CPU: sdk ${tot(a).toFixed(0)} ms, baseline ${tot(b).toFixed(0)} ms, fark ${(tot(a) - tot(b)).toFixed(0)} ms`);
for(const [k, d, x, y] of rows.slice(0, 22)) console.log(`${d.toFixed(0).padStart(6)} ms  (sdk ${x.toFixed(0)} / base ${y.toFixed(0)})  ${k}`);
