import type { Rec } from './rec';
import type { Labels, RawBody, HeadersLike } from './types';

/**
 * Low-allocation entry points used by the bundled adapters instead of the `on_*` events:
 * `start` returns a handle, later calls skip the request-id lookups and the payload
 * objects. For every other client the public interface stays the events.
 */
export const FAST = Symbol.for('inspector_rest.sdk.fast');

export type Handle = Rec;

export interface FastApi {
	/** Returns undefined when the request is not recorded (inactive, sampled out, filtered). */
	start( request_id: string, method: string, url: string, base_labels: Labels | undefined, labels: Labels | undefined, headers: HeadersLike, body: RawBody ): Handle | undefined;
	response( handle: Handle, status: number, headers: HeadersLike, duration_ms: number ): void;
	body( handle: Handle, raw_body: RawBody, bytes: number | undefined ): void;
	error( handle: Handle, phase: string, error: unknown ): void;
	settled( handle: Handle, outcome: 'ok' | 'error', duration_ms: number, error: unknown ): void;
}
