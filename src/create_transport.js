// Monitoring event'lerini inspector sunucusuna taşıyan kuyruk. Üç ilke:
//
//   1. Ana akışı ASLA etkilemez. `push()` senkron ve anlık döner; hiçbir hata
//      dışarı sızmaz. İnspector kapalıysa istekler olduğu gibi çalışmaya devam eder.
//   2. Batch'ler. Her event için ayrı bir HTTP isteği atmak, izlenen isteğin
//      kendisinden daha fazla trafik üretirdi; event'ler biriktirilip toplu gönderilir.
//   3. Devre kesici. Sunucu kapalıyken her `flush_interval_ms`'de bir bağlantı
//      denemesi yapıp ECONNREFUSED yemek anlamsız — üst üste birkaç hatadan sonra
//      bir süre hiç denenmez.
//
// Bağımlılık yok: global `fetch` kullanılıyor (Node >= 20'de `fetch` ve
// `AbortSignal.timeout` var).
const randomUUID = require('./uuid');

// `server_url` verilmezse event'ler barındırılan inspector API'sine gider.
const DEFAULT_SERVER_URL = 'https://api.inspector.rest';

const DEFAULTS = {
	batch_size: 50,
	flush_interval_ms: 500,
	max_queue: 5000,
	timeout_ms: 5000,
	// Üst üste bu kadar başarısız flush'tan sonra devre açılır.
	failure_threshold: 3,
	// Devre açıkken bu kadar süre hiç denenmez.
	circuit_open_ms: 30_000,
};

module.exports = ( options = {} ) => {
	const {
		server_key,
		service,
		batch_size,
		flush_interval_ms,
		max_queue,
		timeout_ms,
		failure_threshold,
		circuit_open_ms,
	} = { ...DEFAULTS, ...options };

	const ingest_url = new URL('/api/ingest', options.server_url || DEFAULT_SERVER_URL).toString();

	// `server_key` yoksa API her batch'i 401 ile reddeder. Boşuna trafik ve her batch için
	// uyarı üretmemek için gönderim kapalı kalır (`push` / `flush` / `close` no-op), bir
	// kez uyarılır. Uygulamanın istekleri etkilenmez.
	if(!server_key) {
		console.warn('[inspector] server_key verilmedi: event gönderilmeyecek (console\'da ortamın ingest key\'i gerekir)');
		return { push: () => {}, flush: async () => {}, close: async () => {} };
	}

	const instance_id = randomUUID();

	let queue = [];
	// max_queue aşıldığında düşürülen event sayısı; bir sonraki başarılı flush'ta
	// sunucuya bildirilir ki inspector'da "burada boşluk var" görünsün.
	let dropped = 0;
	let consecutive_failures = 0;
	let circuit_open_until = 0;
	let warned_down = false;
	let flushing = false;
	let timer = null;
	let immediate_scheduled = false;

	const schedule = () => {
		if(timer) return;
		timer = setTimeout(() => {
			timer = null;
			flush().catch(() => {});
		}, flush_interval_ms);
		// Monitoring, process'in kapanmasını geciktirmesin.
		timer.unref?.();
	};

	// `batch_size` dolduğunda flush'ı BU ÇAĞRININ call stack'inde değil, bir sonraki
	// tick'te çalıştırır. `flush()` gövdeleri JSON.stringify eder — bu, isteği tetikleyen
	// senkron event zincirinde (ör. bir sonraki request'in başlaması) çalışırsa event
	// loop'u kısa süreliğine bloklar ve paralel giden diğer isteklerin devamını geciktirir.
	const schedule_immediate = () => {
		if(immediate_scheduled) return;
		immediate_scheduled = true;
		setImmediate(() => {
			immediate_scheduled = false;
			flush().catch(() => {});
		});
	};

	const push = ( event ) => {
		queue.push(event);

		if(queue.length > max_queue) {
			const overflow = queue.length - max_queue;
			queue.splice(0, overflow);
			dropped += overflow;
		}

		if(queue.length >= batch_size) {
			schedule_immediate();
		} else {
			schedule();
		}
	};

	const flush = async () => {
		if(flushing) return;
		if(queue.length === 0) return;

		const now = Date.now();
		if(now < circuit_open_until) return;

		flushing = true;
		const batch = queue;
		const batch_dropped = dropped;
		queue = [];
		dropped = 0;

		try {
			const res = await fetch(ingest_url, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-inspector-key': server_key,
				},
				body: JSON.stringify({ service, instance_id, dropped: batch_dropped, events: batch }),
				signal: AbortSignal.timeout(timeout_ms),
			});

			if(!res.ok) {
				const error = new Error(`inspector ${res.status}`);
				// 4xx (408/429 hariç) tekrar denemekle düzelmez (geçersiz gövde, yanlış key): batch düşer.
				error.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
				throw error;
			}

			consecutive_failures = 0;
			if(warned_down) {
				warned_down = false;
				console.warn('[inspector] inspector tekrar erişilebilir, event akışı sürüyor');
			}
		} catch (err) {
			if(err.permanent) {
				dropped = batch_dropped + batch.length;
				console.warn(`[inspector] ${err.message}: ${batch.length} event reddedildi ve atıldı`);
				return;
			}

			// Batch'i geri koy (en öne — sıra korunur), ama kuyruk sınırını yine uygula.
			queue = batch.concat(queue);
			dropped = batch_dropped;
			if(queue.length > max_queue) {
				const overflow = queue.length - max_queue;
				queue.splice(0, overflow);
				dropped += overflow;
			}

			consecutive_failures += 1;
			if(consecutive_failures >= failure_threshold) {
				circuit_open_until = Date.now() + circuit_open_ms;
				if(!warned_down) {
					warned_down = true;
					console.warn(`[inspector] inspector'a ulaşılamıyor (${err.message}); ${circuit_open_ms / 1000}s boyunca denenmeyecek, istekler etkilenmiyor`);
				}
			}
		} finally {
			flushing = false;
			if(queue.length > 0) schedule();
		}
	};

	// dispose sırasında elde kalan event'leri bir kez göndermeyi dener.
	const close = async () => {
		if(timer) { clearTimeout(timer); timer = null; }
		circuit_open_until = 0;
		await flush().catch(() => {});
	};

	return { push, flush, close };
};
