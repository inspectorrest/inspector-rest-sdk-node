const create_transport = require('./create_transport');
const serialize_error = require('./serialize_error');
const normalize_labels = require('./normalize_labels');
const { current_labels } = require('./label_context');
const { get_runtime_identity } = require('#platform');

// Bir inspector sunucusuna (bkz. @sqaft/inspector-api) event gönderen örnek. HTTP
// client'ların (reverse-client, axios, ...) lifecycle event'lerini düz JSON event'lere
// çevirip transport kuyruğuna koyar. Her `on_*` metodu senkron ve anlık döner
// (transport.push kuyruğa atıp çıkar) — çağıran isteğin akışına hiçbir şey eklemez.
//
// İstek/yanıt verisi (header'lar, proxy URL, gövdeler) hiçbir maskeleme veya kırpmadan
// olduğu gibi iletilir — inspector'da tam veri görünür. `max_body_bytes` verilmişse
// gövdeler (istek + response + raw_body) o boyuta kırpılır ve event'e
// `body_truncated: true` eklenir — büyük/base64 gövdelerin hem kuyruğu hem serialize
// maliyetini şişirmesini önlemek için. Kırpma varsayılan olarak KAPALIDIR.
//
// Label'lar key bazında birleşir; sonraki, önceki key'i ezer:
//   runtime identity (server_host/app_package/app_commit, bkz. runtime_identity.js)
//   create_inspector({ labels })    — örnek bazlı
//   with_labels(...)                — AsyncLocalStorage bağlamı
//   event payload'ındaki `labels`   — istek bazlı (adapter'ın taşıdığı), en yüksek öncelik
//
// `app_package`/`app_commit`, bu fonksiyonu ÇAĞIRAN KODUN bulunduğu paketi işaret eder.
// Bunun için stack trace bilerek burada, SENKRON çağrı anında yakalanır: `emit()` içinde
// yakalasaydık orijinal çağıranın stack'i çoktan kaybolmuş olurdu. Aynı sebeple
// `get_runtime_identity` de burada BİR KEZ çağrılır.

const encoder = new TextEncoder();

const truncate_body = ( value, max_body_bytes ) => {
	if(value === undefined || max_body_bytes == null || typeof value !== 'string') return { body: value };

	const bytes = encoder.encode(value);
	if(bytes.length <= max_body_bytes) return { body: value };

	return { body: new TextDecoder().decode(bytes.subarray(0, max_body_bytes)), truncated: true };
};

module.exports = ( config = {} ) => {
	const caller_stack = new Error().stack;
	const runtime_identity = get_runtime_identity(caller_stack);

	const {
		labels: base_labels,
		capture_body = true,
		max_body_bytes,
		error_details,
	} = config;

	const transport = create_transport(config);

	const captured_body = ( value ) => {
		if(!capture_body) return {};

		const { body, truncated } = truncate_body(value, max_body_bytes);
		return truncated ? { body, body_truncated: true } : { body };
	};

	// serialize_error yalnızca name/message/code/stack/request_id çıkarır. Hata sınıfının
	// kendi alanları çağıran tarafa özeldir — çağıran bir `error_details(err)` hook'u
	// verirse çıktısı serialize edilmiş hataya `details` olarak eklenir. Hook fırlatırsa
	// yutulur.
	const with_details = ( serialized, raw ) => {
		if(!serialized || typeof error_details !== 'function') return serialized;
		try {
			const details = error_details(raw);
			return details === undefined || details === null ? serialized : { ...serialized, details };
		} catch (err) {
			console.warn('[inspector] error_details hata fırlattı, atlanıyor:', err.message);
			return serialized;
		}
	};

	const emit = ( type, payload, extra ) => {
		transport.push({
			type,
			ts: Date.now(),
			request_id: payload.request_id,
			labels: normalize_labels({ ...runtime_identity, ...base_labels, ...current_labels(), ...payload.labels }),
			...extra,
		});
	};

	return {
		on_request: ( p ) => emit('request', p, {
			attempt: p.attempt,
			method: p.method,
			url: p.url,
			headers: p.headers,
			proxy_url: p.proxy_url,
			...captured_body(p.body),
		}),

		on_response: ( p ) => emit('response', p, {
			attempt: p.attempt,
			status: p.status,
			headers: p.headers,
			duration_ms: p.duration_ms,
		}),

		on_body: ( p ) => emit('body', p, {
			attempt: p.attempt,
			bytes: p.bytes,
			parse_ok: p.parse_ok,
			read_ms: p.read_ms,
			...captured_body(p.raw_body),
		}),

		on_retry: ( p ) => emit('retry', p, {
			attempt: p.attempt,
			policy: p.policy,
			stage: p.stage,
			delay_ms: p.delay_ms,
			exhausted: p.exhausted,
		}),

		on_error: ( p ) => emit('error', p, {
			attempt: p.attempt,
			phase: p.phase,
			error: with_details(serialize_error(p.error), p.error),
		}),

		on_settled: ( p ) => emit('settled', p, {
			method: p.method,
			url: p.url,
			attempts: p.attempts,
			outcome: p.outcome,
			duration_ms: p.duration_ms,
			error: p.error ? with_details(serialize_error(p.error), p.error) : undefined,
		}),

		flush: () => transport.flush(),
		close: () => transport.close(),
	};
};
