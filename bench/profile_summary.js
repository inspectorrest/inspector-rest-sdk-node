// node profile_summary.js results/prof/x.cpuprofile  -> self-time distribution (per file/group)
const fs = require('node:fs');
const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const byId = new Map(p.nodes.map(( n ) => [n.id, n]));
const self = new Map();
const dt = p.timeDeltas;
p.samples.forEach(( id, i ) => self.set(id, (self.get(id) || 0) + (dt[i] || 0)));
const total = [...self.values()].reduce(( a, b ) => a + b, 0);
const group = ( cf ) => {
	const u = cf.url || '';
	if(u.includes('/dist/src/adapters')) return 'SDK adapters/axios.js';
	if(u.includes('/dist/src/')) return `SDK ${u.split('/src/')[1]}`;
	if(u.includes('node_modules/axios')) return 'axios';
	if(u.includes('node_modules')) return 'node_modules (diger)';
	if(u.startsWith('node:internal/deps/undici') || u.includes('undici')) return 'undici (fetch)';
	if(u.startsWith('node:')) return `node:${u.slice(5).split('/')[0]}${u.includes('/') ? '/' + (u.slice(5).split('/')[1] || '') : ''}`;
	if(!u) return cf.functionName === '(garbage collector)' ? '(GC)' : cf.functionName || '(native)';
	return u.split('/').pop();
};
const g = new Map(); const fn = new Map();
for(const [id, t] of self) { const cf = byId.get(id).callFrame; const k = group(cf); g.set(k, (g.get(k) || 0) + t); const fk = `${cf.functionName || '(anon)'} ${group(cf)}:${cf.lineNumber + 1}`; fn.set(fk, (fn.get(fk) || 0) + t); }
const top = ( m, n ) => [...m].sort(( a, b ) => b[1] - a[1]).slice(0, n);
console.log(`toplam ${(total / 1000).toFixed(0)} ms`);
console.log('-- gruplar'); for(const [k, v] of top(g, 14)) console.log(`${(100 * v / total).toFixed(1).padStart(5)}%  ${(v / 1000).toFixed(0).padStart(6)} ms  ${k}`);
console.log('-- fonksiyonlar'); for(const [k, v] of top(fn, 16)) console.log(`${(100 * v / total).toFixed(1).padStart(5)}%  ${(v / 1000).toFixed(0).padStart(6)} ms  ${k}`);
