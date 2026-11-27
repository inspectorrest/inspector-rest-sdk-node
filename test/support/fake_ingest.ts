import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import zlib from 'node:zlib';
import type { IngestEnvelope, IngestRecord } from '../../src/schema';

export interface ReceivedBatch {
	envelope: IngestEnvelope;
	headers: http.IncomingHttpHeaders;
	parts: Map<string, { content_type: string; data: Buffer }>;
	wire_bytes: number;
	json_bytes: number;
	multipart: boolean;
	received_at: number;
}

export interface Reply {
	status?: number;
	headers?: Record<string, string>;
	body?: unknown;
	/** Delay before the response (ms). */
	delay_ms?: number;
	/** Close the socket without answering. */
	destroy?: boolean;
}

export type Responder = ( batch: ReceivedBatch, index: number ) => Reply | undefined | Promise<Reply | undefined>;

const decode = ( body: Buffer, encoding: string | undefined ): Buffer => {
	if(encoding === 'zstd') return zlib.zstdDecompressSync(body);
	if(encoding === 'gzip') return zlib.gunzipSync(body);
	return body;
};

const parse_multipart = ( body: Buffer, boundary: string ): Map<string, { content_type: string; data: Buffer }> => {
	const parts = new Map<string, { content_type: string; data: Buffer }>();
	const delimiter = Buffer.from(`--${boundary}`);
	let pos = body.indexOf(delimiter);
	while(pos !== -1) {
		const start = pos + delimiter.length;
		if(body.subarray(start, start + 2).toString() === '--') break;
		const header_end = body.indexOf('\r\n\r\n', start);
		const next = body.indexOf(delimiter, header_end);
		if(header_end === -1 || next === -1) break;
		const header_text = body.subarray(start, header_end).toString();
		const name = /name="([^"]+)"/.exec(header_text)?.[1] ?? '';
		const content_type = /content-type:\s*(.+)/i.exec(header_text)?.[1]?.trim() ?? '';
		parts.set(name, { content_type, data: body.subarray(header_end + 4, next - 2) });
		pos = next;
	}
	return parts;
};

export class FakeIngest {
	batches: ReceivedBatch[] = [];
	requests = 0;
	responder: Responder | undefined;
	private server: http.Server;
	private sockets = new Set<Socket>();
	url = '';

	constructor() {
		this.server = http.createServer(( req, res ) => {
			const chunks: Buffer[] = [];
			req.on('data', ( c: Buffer ) => chunks.push(c));
			req.on('end', () => { void this.handle(req, res, Buffer.concat(chunks)); });
		});
		this.server.on('connection', ( socket ) => {
			this.sockets.add(socket);
			socket.on('close', () => this.sockets.delete(socket));
		});
	}

	private async handle( req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer ): Promise<void> {
		const index = this.requests++;
		let batch: ReceivedBatch;
		try {
			const decoded = decode(raw, req.headers['content-encoding']);
			const content_type = req.headers['content-type'] ?? '';
			const boundary = /boundary=(.+)$/.exec(content_type)?.[1];
			let json = decoded;
			let parts = new Map<string, { content_type: string; data: Buffer }>();
			if(content_type.startsWith('multipart/form-data') && boundary) {
				parts = parse_multipart(decoded, boundary);
				json = (parts.get('batch') as { data: Buffer }).data;
				parts.delete('batch');
			}
			batch = {
				envelope: JSON.parse(json.toString('utf8')) as IngestEnvelope,
				headers: req.headers, parts, wire_bytes: raw.length, json_bytes: json.length,
				multipart: Boolean(boundary), received_at: Date.now(),
			};
		} catch (err) {
			res.writeHead(400, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: { code: 'invalid_body', message: String(err) } }));
			return;
		}

		const reply = (await this.responder?.(batch, index)) ?? {};
		if(reply.destroy) {
			req.socket.destroy();
			return;
		}
		const status = reply.status ?? 200;
		if(status < 300 || reply.status === undefined) this.batches.push(batch);
		else this.rejected.push({ batch, status });
		if(reply.delay_ms) await new Promise(( r ) => { setTimeout(r, reply.delay_ms); });
		res.writeHead(status, { 'content-type': 'application/json', ...reply.headers });
		res.end(JSON.stringify(reply.body ?? (status < 300 ? { accepted: batch.envelope.records.length, rejected: [] } : { error: { code: 'error', message: 'error' } })));
	}

	rejected: Array<{ batch: ReceivedBatch; status: number }> = [];

	async start(): Promise<this> {
		await new Promise<void>(( resolve ) => { this.server.listen(0, '127.0.0.1', resolve); });
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		return this;
	}

	async stop(): Promise<void> {
		for(const socket of this.sockets) socket.destroy();
		await new Promise<void>(( resolve ) => { this.server.close(() => resolve()); });
	}

	records(): IngestRecord[] {
		return this.batches.flatMap(( b ) => b.envelope.records);
	}

	/** Latest version of every request (a later record replaces the earlier one; an in-progress one never replaces a complete one). */
	latest(): Map<string, IngestRecord> {
		const out = new Map<string, IngestRecord>();
		for(const record of this.records()) {
			const previous = out.get(record.request_id);
			if(previous && !previous.in_progress && record.in_progress) continue;
			out.set(record.request_id, record);
		}
		return out;
	}
}

export const sleep = ( ms: number ): Promise<void> => new Promise(( resolve ) => { setTimeout(resolve, ms); });

export const wait_for = async ( check: () => boolean, timeout_ms = 5000 ): Promise<void> => {
	const start = Date.now();
	while(!check()) {
		if(Date.now() - start > timeout_ms) throw new Error('wait_for timed out');
		await sleep(10);
	}
};
