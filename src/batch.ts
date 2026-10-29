import { encode_utf8 } from './bodies';
import type { Compressor } from './compress';
import type { IngestDropped } from './schema';
import { BATCH_PART_NAME } from './schema';
import type { BinaryPart, Big } from './serialize';

export interface Chunk {
	bufs: Uint8Array[];
	bytes: number;
	count: number;
	parts: BinaryPart[];
}

export interface Batch {
	seq: number;
	batch_id: string;
	dropped: IngestDropped;
	chunks: Chunk[];
	record_count: number;
	/** Serileştirilmiş JSON baytları + binary parça baytları. */
	bytes: number;
	/** Şimdiye kadarki başarısız gönderim denemeleri. */
	failures: number;
	/** Bu duvar saati zamanından önce yeniden gönderme. */
	ready_at: number;
}

export const SLICE = 32 * 1024;
const FLUSH_PENDING_AT = 128 * 1024;
const COMMA = encode_utf8(',');

/** Bir chunk'ın serileştirilmiş kayıtlarını bayt buffer'ları olarak toplar. */
export class ChunkBuilder {
	bufs: Uint8Array[] = [];
	bytes = 0;
	count = 0;
	parts: BinaryPart[] = [];
	private pending: string[] = [];
	private pending_len = 0;

	add_string( s: string ): void {
		this.pending.push(s);
		this.pending_len += s.length;
		if(this.pending_len >= FLUSH_PENDING_AT) this.flush_pending();
	}

	flush_pending(): void {
		if(this.pending_len === 0 && this.pending.length === 0) return;
		const buf = encode_utf8(this.pending.length === 1 ? (this.pending[0] as string) : this.pending.join(''));
		this.bufs.push(buf);
		this.bytes += buf.byteLength;
		this.pending = [];
		this.pending_len = 0;
	}

	/** Büyük bir gövde metnini dilim dilim escape eder; `tick` dilimler arasında event loop'a söz bırakabilir. */
	async add_big( big: Big, tick: () => Promise<void> ): Promise<void> {
		const source = big.source;
		if(typeof source === 'string') {
			for(let i = 0; i < source.length; i += SLICE) {
				const escaped = JSON.stringify(source.slice(i, i + SLICE));
				this.add_string(escaped.slice(1, -1));
				await tick();
			}
			return;
		}

		const decoder = new TextDecoder();
		for(let i = 0; i < source.byteLength; i += SLICE) {
			const text = decoder.decode(source.subarray(i, i + SLICE), { stream: true });
			if(text) this.add_string(JSON.stringify(text).slice(1, -1));
			await tick();
		}
		const rest = decoder.decode();
		if(rest) this.add_string(JSON.stringify(rest).slice(1, -1));
	}

	finish_record( parts: BinaryPart[] ): void {
		this.count++;
		for(const part of parts) {
			this.parts.push(part);
			this.bytes += part.data.byteLength;
		}
	}

	build(): Chunk {
		this.flush_pending();
		return { bufs: this.bufs, bytes: this.bytes, count: this.count, parts: this.parts };
	}
}

export interface EnvelopeInfo {
	sdk: { name: string; version: string; runtime: string };
	service: string | undefined;
	instance_id: string;
}

const envelope_head = ( batch: Batch, info: EnvelopeInfo, sent_at: number ): Uint8Array => encode_utf8(
	`{"v":1,"sdk":${JSON.stringify(info.sdk)},"sent_at":${sent_at},"service":${JSON.stringify(info.service ?? null)},`
	+ `"instance_id":${JSON.stringify(info.instance_id)},"seq":${batch.seq},"batch_id":${JSON.stringify(batch.batch_id)},`
	+ `"dropped":${JSON.stringify(batch.dropped)},"records":[`,
);

const TAIL = encode_utf8(']}');

export interface Assembled {
	bufs: Uint8Array[];
	content_type: string;
}

/** JSON gövde ya da binary varsa `multipart/form-data` (önce JSON parçası, sonra her binary gövde için bir parça). */
export const assemble = ( batch: Batch, info: EnvelopeInfo, sent_at: number ): Assembled => {
	const json: Uint8Array[] = [envelope_head(batch, info, sent_at)];
	const parts: BinaryPart[] = [];
	batch.chunks.forEach(( chunk, index ) => {
		if(index > 0) json.push(COMMA);
		for(const buf of chunk.bufs) json.push(buf);
		for(const part of chunk.parts) parts.push(part);
	});
	json.push(TAIL);

	if(parts.length === 0) return { bufs: json, content_type: 'application/json' };

	const boundary = `----inspector${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
	const bufs: Uint8Array[] = [encode_utf8(`--${boundary}\r\ncontent-disposition: form-data; name="${BATCH_PART_NAME}"\r\ncontent-type: application/json\r\n\r\n`)];
	for(const buf of json) bufs.push(buf);
	for(const part of parts) {
		bufs.push(encode_utf8(`\r\n--${boundary}\r\ncontent-disposition: form-data; name="${part.name}"\r\ncontent-type: ${part.content_type.replace(/[\r\n]/g, '')}\r\n\r\n`));
		bufs.push(part.data);
	}
	bufs.push(encode_utf8(`\r\n--${boundary}--\r\n`));
	return { bufs, content_type: `multipart/form-data; boundary=${boundary}` };
};

export const concat_bytes = ( list: Uint8Array[] ): Uint8Array => {
	if(list.length === 1) return list[0] as Uint8Array;
	if(typeof Buffer !== 'undefined') return Buffer.concat(list);

	let total = 0;
	for(const b of list) total += b.byteLength;
	const out = new Uint8Array(total);
	let at = 0;
	for(const b of list) {
		out.set(b, at);
		at += b.byteLength;
	}
	return out;
};

const UNIT_MAX = 2 * 1024 * 1024;

/**
 * `bufs` dizisini 2 MiB'a kadar bağımsız birimler halinde sıkıştırır (libuv havuzunda paralel)
 * ve sonuçları birleştirir. Birleştirilmiş zstd frame'leri / gzip üyeleri tek akış olarak çözülür.
 */
export const compress_bufs = async ( bufs: Uint8Array[], compressor: Compressor ): Promise<Uint8Array> => {
	if(compressor.codec === 'none') return concat_bytes(bufs);

	const units: Uint8Array[] = [];
	let group: Uint8Array[] = [];
	let group_bytes = 0;
	const close_group = () => {
		if(group.length > 0) units.push(concat_bytes(group));
		group = [];
		group_bytes = 0;
	};

	for(const buf of bufs) {
		if(group_bytes + buf.byteLength > UNIT_MAX) close_group();
		group.push(buf);
		group_bytes += buf.byteLength;
	}
	close_group();

	return concat_bytes(await Promise.all(units.map(( unit ) => compressor.compress(unit))));
};

/** Bir batch'i chunk sınırında ikiye böler; tek chunk varsa undefined döner. */
export const split_chunks = ( chunks: Chunk[] ): [Chunk[], Chunk[]] | undefined => {
	if(chunks.length < 2) return undefined;
	const half = Math.ceil(chunks.length / 2);
	return [chunks.slice(0, half), chunks.slice(half)];
};
