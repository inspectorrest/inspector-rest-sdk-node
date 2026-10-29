import type * as Zlib from 'node:zlib';
import { get_builtin } from './runtime';
import type { CompressionPreference } from './types';

export type Codec = 'zstd' | 'gzip' | 'none';

export interface Compressor {
	codec: Codec;
	/** Tek bir birimi sıkıştırır. Ayrı ayrı sıkıştırılan birimler geçerli bir birleşik akış oluşturur (zstd frame'leri, gzip üyeleri). */
	compress( input: Uint8Array ): Promise<Uint8Array>;
}

const zlib = get_builtin<typeof Zlib>('node:zlib');

const zstd_available = (): boolean => typeof zlib?.zstdCompress === 'function';

const node_compressor = ( codec: 'zstd' | 'gzip' ): Compressor => {
	const z = zlib as typeof Zlib;
	if(codec === 'zstd') {
		const params = { [z.constants.ZSTD_c_compressionLevel]: 3 };
		return {
			codec,
			compress: ( input ) => new Promise(( resolve, reject ) => {
				z.zstdCompress(input, { params }, ( err, out ) => (err ? reject(err) : resolve(out)));
			}),
		};
	}
	return {
		codec,
		compress: ( input ) => new Promise(( resolve, reject ) => {
			z.gzip(input, { level: 1 }, ( err, out ) => (err ? reject(err) : resolve(out)));
		}),
	};
};

const web_gzip_compressor = (): Compressor | undefined => {
	if(typeof CompressionStream === 'undefined' || typeof Response === 'undefined') return undefined;
	return {
		codec: 'gzip',
		compress: async ( input ) => {
			const stream = new Blob([input as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'));
			return new Uint8Array(await new Response(stream).arrayBuffer());
		},
	};
};

export const none_compressor: Compressor = { codec: 'none', compress: ( input ) => Promise.resolve(input) };

/** Runtime'da varsa zstd, yoksa gzip (Node zlib, sonra web `CompressionStream`), o da yoksa sıkıştırma yok. */
export const select_compressor = ( preference: CompressionPreference = 'auto' ): Compressor => {
	if(preference === 'none') return none_compressor;
	if(zlib) {
		if((preference === 'auto' || preference === 'zstd') && zstd_available()) return node_compressor('zstd');
		return node_compressor('gzip');
	}
	return web_gzip_compressor() ?? none_compressor;
};

export const gzip_compressor = (): Compressor => (zlib ? node_compressor('gzip') : (web_gzip_compressor() ?? none_compressor));
