// Bir Error, `JSON.stringify` ile `{}` olur (name/message/stack enumerable değil).
// Monitoring event'leri ağ üzerinden JSON olarak gittiği için hatayı elle düz bir
// objeye çeviriyoruz. `run_request.js` kaçan her hataya `err.request_id` iliştiriyor
// (bkz. run_request.js sonundaki catch) — o alan da taşınıyor ki inspector tarafında
// hata ile isteğin korelasyonu kopmasın.
//
// Error olmayan bir değer fırlatılmış olabilir (throw 'string', throw { code }) —
// o durumda elde ne varsa onu koru, hiç değilse `String(value)`.
module.exports = ( err ) => {
	if(err == null) return null;

	if(err instanceof Error) {
		return {
			name: err.name,
			message: err.message,
			code: err.code,
			stack: err.stack,
			request_id: err.request_id,
		};
	}

	if(typeof err === 'object') {
		return {
			name: err.name,
			message: err.message ?? String(err),
			code: err.code,
			request_id: err.request_id,
		};
	}

	return { message: String(err) };
};
