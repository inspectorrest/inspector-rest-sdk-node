'use strict';
// Sahte ingest sunucusu (ayrı process). POST /api/ingest kabul eder, zstd / gzip çözer,
// kayıtları sayar ve 200 döner.
//   GET  /__stats               -> sayaçlar
//   POST /__reset               -> sayaçları sıfırla
//   POST /__config?delay_ms=N   -> her ingest yanıtını N ms geciktir (yavaş uzak sunucu)
// Kayıtlar JSON.parse yerine `{"request_id":"` önekiyle sayılır; böylece bu
// process asla darboğaz olmaz; `--strict` JSON.parse'a (doğrulama) geçer.
const http = require('node:http');
const zlib = require('node:zlib');

const PORT = Number(process.env.INGEST_PORT || 19002);
const STRICT = process.argv.includes('--strict');

let delay_ms = 0;
const fresh = () => ({
	requests: 0, events: 0, in_progress: 0, bytes: 0, json_bytes: 0, dropped: 0, dropped_text_bodies: 0, dropped_binary_bodies: 0,
	max_batch_events: 0, max_batch_bytes: 0, bad_key: 0, parse_errors: 0,
});
let stats = fresh();

const MARK = Buffer.from('{"request_id":"');
const IN_PROGRESS = Buffer.from('"in_progress":true');

const count = ( buf, mark ) => {
	let n = 0;
	let pos = 0;
	while((pos = buf.indexOf(mark, pos)) !== -1) { n++; pos += mark.length; }
	return n;
};

const decode = ( body, encoding ) => {
	if(encoding === 'zstd') return zlib.zstdDecompressSync(body);
	if(encoding === 'gzip') return zlib.gunzipSync(body);
	return body;
};

const server = http.createServer(( req, res ) => {
	const url = new URL(req.url, 'http://x');

	if(url.pathname === '/__stats') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ...stats, delay_ms })); }
	if(url.pathname === '/__reset') { stats = fresh(); req.resume(); return res.end('ok'); }
	if(url.pathname === '/__config') { delay_ms = Number(url.searchParams.get('delay_ms') || 0); req.resume(); return res.end('ok'); }

	if(url.pathname !== '/api/ingest' || req.method !== 'POST') { req.resume(); res.writeHead(404); return res.end(); }

	const chunks = [];
	let size = 0;
	req.on('data', ( c ) => { chunks.push(c); size += c.length; });
	req.on('end', () => {
		const wire = Buffer.concat(chunks, size);
		if(req.headers['x-inspector-key'] !== 'irk_test_x') stats.bad_key++;

		let events = 0;
		let in_progress = 0;
		let json_bytes = 0;
		try {
			const buf = decode(wire, req.headers['content-encoding']);
			json_bytes = buf.length;
			const head = buf.toString('latin1', 0, Math.min(buf.length, 600));
			const dropped = /"dropped":\{"records":(\d+),"text_bodies":(\d+),"binary_bodies":(\d+)\}/.exec(head);
			if(dropped) {
				stats.dropped += Number(dropped[1]);
				stats.dropped_text_bodies += Number(dropped[2]);
				stats.dropped_binary_bodies += Number(dropped[3]);
			}
			if(STRICT) {
				const parsed = JSON.parse(buf.toString('utf8'));
				events = parsed.records.length;
				in_progress = parsed.records.filter(( r ) => r.in_progress).length;
			} else {
				events = count(buf, MARK);
				in_progress = count(buf, IN_PROGRESS);
			}
		} catch { stats.parse_errors++; }

		stats.requests++;
		stats.events += events;
		stats.in_progress += in_progress;
		stats.bytes += size;
		stats.json_bytes += json_bytes;
		stats.max_batch_events = Math.max(stats.max_batch_events, events);
		stats.max_batch_bytes = Math.max(stats.max_batch_bytes, size);

		const done = () => { res.setHeader('content-type', 'application/json'); res.end(`{"accepted":${events},"rejected":[]}`); };
		delay_ms > 0 ? setTimeout(done, delay_ms) : done();
	});
});
server.keepAliveTimeout = 60_000;
server.listen(PORT, '127.0.0.1', () => console.log(`ingest ready ${PORT}`));
