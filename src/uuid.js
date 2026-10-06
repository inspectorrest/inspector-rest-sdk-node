// Her çalışma zamanında (Node ≥ 20, Cloudflare Workers, tarayıcı) bulunan global Web Crypto.
module.exports = () => globalThis.crypto.randomUUID();
