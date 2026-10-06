// Node dışı çalışma zamanları (Cloudflare Workers, tarayıcı; package.json `imports` → `#platform`,
// `workerd` / `worker` / `browser` koşulları). `node:*` modülü kullanmaz.
//
// AsyncLocalStorage olmadığı için label bağlamı bir yığındır: `with_labels(labels, fn)` çalışırken
// (async `fn` ise promise sonuçlanana kadar) başlatılan istekler bu label'ları taşır. Aynı anda
// birden çok `with_labels` süren eşzamanlı akışlarda en içteki bağlam kazanır; kesin ayrım gereken
// yerde label'lar istek başına (`inspector_labels`) verilmelidir.
const stack = [];

const label_store = {
	run: ( labels, fn ) => {
		stack.push(labels);
		const pop = () => {
			const index = stack.lastIndexOf(labels);
			if(index !== -1) stack.splice(index, 1);
		};

		let result;
		try {
			result = fn();
		} catch (err) {
			pop();
			throw err;
		}

		if(result && typeof result.then === 'function') {
			return result.then(( value ) => { pop(); return value; }, ( err ) => { pop(); throw err; });
		}

		pop();
		return result;
	},
	current: () => stack[stack.length - 1] ?? {},
};

// Host/paket/commit bilgisi dosya sistemine bağlıdır; bu ortamlarda otomatik label yoktur.
const get_runtime_identity = () => ({});

module.exports = { label_store, get_runtime_identity };
