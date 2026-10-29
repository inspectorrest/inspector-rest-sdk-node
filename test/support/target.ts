import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TargetRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
}

/** Enstrümante edilmiş istemcilerin konuştuğu yerel HTTP sunucusu. */
export class Target {
	requests: TargetRequest[] = [];
	handler: ( req: TargetRequest, res: http.ServerResponse ) => void = ( _req, res ) => {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ok: true }));
	};
	url = '';
	private server: http.Server;

	constructor() {
		this.server = http.createServer(( req, res ) => {
			const chunks: Buffer[] = [];
			req.on('data', ( c: Buffer ) => chunks.push(c));
			req.on('end', () => {
				const captured = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
				this.requests.push(captured);
				this.handler(captured, res);
			});
		});
	}

	async start(): Promise<this> {
		await new Promise<void>(( resolve ) => { this.server.listen(0, '127.0.0.1', resolve); });
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		return this;
	}

	async stop(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>(( resolve ) => { this.server.close(() => resolve()); });
	}
}
