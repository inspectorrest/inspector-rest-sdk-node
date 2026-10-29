import type { Rec } from './rec';
import type { Labels, RawBody, HeadersLike } from './types';

/**
 * Paketlenmiş adapter'ların `on_*` olayları yerine kullandığı, az allocation yapan giriş noktaları:
 * `start` bir handle döner, sonraki çağrılar request-id aramalarını ve payload
 * nesnelerini atlar. Diğer tüm istemciler için genel arayüz olaylar olarak kalır.
 */
export const FAST = Symbol.for('inspector_rest.sdk.fast');

export type Handle = Rec;

export interface FastApi {
	/** İstek kaydedilmiyorsa (pasif, örneklemeyle elenmiş, filtrelenmiş) undefined döner. */
	start( request_id: string, method: string, url: string, base_labels: Labels | undefined, labels: Labels | undefined, headers: HeadersLike, body: RawBody ): Handle | undefined;
	response( handle: Handle, status: number, headers: HeadersLike, duration_ms: number ): void;
	body( handle: Handle, raw_body: RawBody, bytes: number | undefined ): void;
	error( handle: Handle, phase: string, error: unknown ): void;
	settled( handle: Handle, outcome: 'ok' | 'error', duration_ms: number, error: unknown ): void;
}
