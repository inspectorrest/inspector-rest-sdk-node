// Node'a özgü parçalar (package.json `imports` → `#platform`, `default` koşulu): çağrı ağacı
// boyunca taşınan label bağlamı (AsyncLocalStorage) ve ortam kimliği (host/paket/commit).
const { AsyncLocalStorage } = require('async_hooks');
const { get_runtime_identity } = require('../runtime_identity');

// Bağlam, paketin birden çok kopyası kurulduğunda da (ör. tüketici ve bir SDK farklı kopya
// yüklerse) paylaşılsın diye global bir sembol altında tutulur.
const STORAGE_KEY = Symbol.for('sqaft.inspector_sdk.label_storage');
const storage = (globalThis[STORAGE_KEY] ??= new AsyncLocalStorage());

const label_store = {
	run: ( labels, fn ) => storage.run(labels, fn),
	current: () => storage.getStore() ?? {},
};

module.exports = { label_store, get_runtime_identity };
