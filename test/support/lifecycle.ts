import type { Observer } from '../../src/types';

/** Emits the events of one request the way an engine with retries (reverse-client) does. */
export const run_request = ( o: Observer, id: string, extra: { labels?: Record<string, string>; attempts?: number; fail?: boolean; body?: string } = {} ): void => {
	const attempts = extra.attempts ?? 1;
	const labels = extra.labels;
	for(let attempt = 1; attempt <= attempts; attempt++) {
		const last = attempt === attempts;
		o.on_request({ request_id: id, labels, attempt, method: 'GET', url: `https://api.example.com/items/${id}?a=1`, headers: { Accept: 'application/json' }, proxy_url: null, body: undefined });
		if(last && !extra.fail) {
			o.on_response({ request_id: id, labels, attempt, status: 200, headers: { 'content-type': 'application/json' }, duration_ms: 12.5 });
			o.on_body({ request_id: id, labels, attempt, bytes: (extra.body ?? '{"ok":true}').length, parse_ok: true, read_ms: 1, raw_body: extra.body ?? '{"ok":true}' });
		} else {
			o.on_response({ request_id: id, labels, attempt, status: 503, headers: { 'content-type': 'text/plain' }, duration_ms: 8 });
			o.on_error({ request_id: id, labels, attempt, phase: 'http', error: new Error(`HTTP 503`) });
			o.on_retry({ request_id: id, labels, attempt, policy: 'backoff', stage: 'http', delay_ms: 100, exhausted: last });
		}
	}
	o.on_settled({ request_id: id, labels, method: 'GET', url: `https://api.example.com/items/${id}?a=1`, attempts, outcome: extra.fail ? 'error' : 'ok', duration_ms: 40, error: extra.fail ? new Error('failed') : undefined });
};
