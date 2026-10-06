const randomUUID = require('../uuid');
const { current_labels } = require('../label_context');

// Bir axios instance'ının isteklerini inspector'a bildirir (`request`, `response`, `body`,
// `error` ve `settled` event'leri). Axios'un kendi retry'ı olmadığı için `retry` event'i
// üretilmez, `attempt` her zaman 1'dir.
//
//   const inspector = create_inspector({ server_url, server_key });
//   instrument_axios(axios, inspector, { labels: { service: 'billing' } });
//
// Label'lar: `options.labels` (en düşük) < `with_labels(...)` bağlamı < istek config'indeki
// `inspector_labels`. Bağlam, isteğin başladığı anda yakalanır.
//
// `observer`, `on_request` / `on_response` / `on_body` / `on_error` / `on_settled` metotlarından
// herhangi birini taşıyan bir nesnedir (bir `create_inspector(...)` örneği ya da özel bir observer).
// Observer'ın fırlattığı hata isteği etkilemez (stderr'e yazılır).
//
// Seçenekler:
//   labels          — tüm isteklere eklenen label'lar
//   status_as_error — `true` (varsayılan) iken `validateStatus`'un kabul ettiği 4xx/5xx yanıtlar da
//                     `error` (`phase: http`) + `settled(error)` olarak bildirilir. `false` iken yanıtın
//                     sınıflandırması çağırana bırakılır: istek `settled(ok)` kapanır, çağıran
//                     isterse kendi `error` event'ini (`on_error`) ekler.
//
// Çalışma zamanından bağımsızdır (Node, Cloudflare Workers, tarayıcı): axios'un hangi adapter'ı
// (fetch, xhr, http) kullandığından bağımsız çalışır.
//
// Interceptor'lar tek instance'a bir kez eklenir; aynı instance için iki kez çağrılırsa
// her istek iki kez bildirilir. Dönen fonksiyon interceptor'ları kaldırır.

const to_headers_object = ( headers ) => {
	if(!headers) return {};
	if(typeof headers.toJSON === 'function') return headers.toJSON();
	return { ...headers };
};

const to_body_string = ( data ) => {
	if(data === undefined || data === null) return undefined;
	if(typeof data === 'string') return data;
	if(ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return undefined;
	if(typeof data !== 'object' || typeof data.pipe === 'function') return undefined;
	try {
		return JSON.stringify(data);
	} catch {
		return undefined;
	}
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const raw_to_string = ( raw ) => {
	if(typeof raw === 'string') return raw;
	if(raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return decoder.decode(raw);
	return undefined;
};

const capture_raw_body = function ( data ) {
	this.inspector_raw_body = data;
	return data;
};

const raw_byte_length = ( raw ) => {
	if(typeof raw === 'string') return encoder.encode(raw).length;
	if(raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return raw.byteLength;
	return undefined;
};

module.exports = ( instance, observer, options = {} ) => {
	const { labels: base_labels, status_as_error = true } = options;

	const emit = ( name, payload ) => {
		const method = observer?.[`on_${name}`];
		if(typeof method !== 'function') return;

		try {
			const result = method.call(observer, payload);
			if(result && typeof result.then === 'function') {
				result.then(undefined, ( err ) => console.error(`[inspector] on_${name} reddedildi:`, err));
			}
		} catch (err) {
			console.error(`[inspector] on_${name} hata fırlattı:`, err);
		}
	};

	const labels_of = ( config ) => config.inspector_labels;

	const report_response = ( config, response ) => {
		const request_id = config.inspector_request_id;
		const now = Date.now();
		const labels = labels_of(config);

		emit('response', {
			request_id, labels, attempt: 1,
			status: response.status,
			headers: to_headers_object(response.headers),
			duration_ms: now - config.inspector_started_at,
		});

		const raw = config.inspector_raw_body;
		const raw_string = raw_to_string(raw);
		// axios varsayılan (json) dönüşümünde ayrıştıramadığı gövdeyi string bırakır. Dönüşüm
		// yapılmayan istekte (`responseType` verilmişse) ayrıştırma çağırana aittir.
		const axios_parses = config.responseType === undefined || config.responseType === 'json';
		const parse_ok = !(axios_parses && typeof raw_string === 'string' && typeof response.data === 'string' && /^\s*[{[]/.test(raw_string));

		emit('body', {
			request_id, labels, attempt: 1,
			bytes: raw_byte_length(raw),
			parse_ok,
			read_ms: 0,
			raw_body: raw_string,
		});
	};

	const settle = ( config, outcome, error ) => emit('settled', {
		request_id: config.inspector_request_id,
		labels: labels_of(config),
		method: String(config.method ?? 'get').toUpperCase(),
		url: config.inspector_url,
		attempts: 1,
		outcome,
		duration_ms: Date.now() - config.inspector_started_at,
		error,
	});

	const request_id_interceptor = instance.interceptors.request.use(( config ) => {
		const request_id = randomUUID();

		config.inspector_request_id = request_id;
		config.inspector_started_at = Date.now();
		config.inspector_labels = { ...base_labels, ...current_labels(), ...config.inspector_labels };

		config.inspector_url = instance.getUri(config);
		config.transformResponse = [capture_raw_body, ...[].concat(config.transformResponse ?? [])];

		emit('request', {
			request_id,
			labels: config.inspector_labels,
			attempt: 1,
			method: String(config.method ?? 'get').toUpperCase(),
			url: config.inspector_url,
			headers: to_headers_object(config.headers),
			body: to_body_string(config.data),
		});

		return config;
	});

	const response_interceptor = instance.interceptors.response.use(
		( response ) => {
			const config = response.config;
			if(config?.inspector_request_id) {
				report_response(config, response);

				if(status_as_error && response.status >= 400) {
					const error = new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
					emit('error', { request_id: config.inspector_request_id, labels: labels_of(config), attempt: 1, phase: 'http', error });
					settle(config, 'error', error);
				} else {
					settle(config, 'ok');
				}
			}
			return response;
		},
		( error ) => {
			const config = error?.config;
			if(config?.inspector_request_id) {
				if(error.response) report_response(config, error.response);
				emit('error', {
					request_id: config.inspector_request_id,
					labels: labels_of(config),
					attempt: 1,
					phase: error.response ? 'http' : 'network',
					error,
				});
				settle(config, 'error', error);
			}
			return Promise.reject(error);
		},
	);

	return () => {
		instance.interceptors.request.eject(request_id_interceptor);
		instance.interceptors.response.eject(response_interceptor);
	};
};
