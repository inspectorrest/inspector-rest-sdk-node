'use strict';
// Target server: answers a fixed-size JSON body without delay. Runs with several workers
// (cluster) so that the client (the measured process) is the bottleneck, not the server.
//   GET|POST /small (~1 KB) | /medium (~100 KB) | /large (~1 MB) | /err (500, ~1 KB)
const cluster = require('node:cluster');
const http = require('node:http');

const PORT = Number(process.env.TARGET_PORT || 19001);
const WORKERS = Number(process.env.TARGET_WORKERS || 3);

const { make_body } = require('./bodies');

if(cluster.isPrimary) {
	for(let i = 0; i < WORKERS; i++) cluster.fork();
	let ready = 0;
	cluster.on('message', () => { if(++ready === WORKERS) console.log(`target ready ${PORT}`); });
} else {
	const bodies = { small: make_body(1024), medium: make_body(100 * 1024), large: make_body(1024 * 1024) };
	const headers = ( buf ) => ({ 'content-type': 'application/json', 'content-length': buf.length });

	const server = http.createServer(( req, res ) => {
		const name = req.url.slice(1).split('?')[0];
		const respond = () => {
			if(name === 'err') { res.writeHead(500, headers(bodies.small)); return res.end(bodies.small); }
			const body = bodies[name];
			if(!body) { res.writeHead(404); return res.end(); }
			res.writeHead(200, headers(body));
			res.end(body);
		};
		if(req.method === 'POST' || req.method === 'PUT') { req.on('end', respond); req.resume(); } else respond();
	});
	server.keepAliveTimeout = 60_000;
	server.listen(PORT, '127.0.0.1', () => process.send('ready'));
}
