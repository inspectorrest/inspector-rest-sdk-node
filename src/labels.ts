import type { Labels } from './types';
import { get_builtin } from './runtime';

// AsyncLocalStorage ile (Node, nodejs_compat'li Workers) `with_labels` async çağrı ağacını izler.
// Olmadan label'lar yalnızca `fn`'in senkron kısmına uygulanır.
// Storage global bir symbol altında tutulur; böylece paketin birden çok kopyası onu paylaşır.
interface Storage {
	run<T>( store: Labels, fn: () => T ): T;
	getStore(): Labels | undefined;
}

const STORAGE_KEY = Symbol.for('inspector_rest.sdk.label_storage');
const EMPTY: Labels = Object.freeze({});

const create_storage = (): Storage | undefined => {
	const holder = globalThis as unknown as Record<symbol, Storage | undefined>;
	const existing = holder[STORAGE_KEY];
	if(existing) return existing;

	const mod = get_builtin<{ AsyncLocalStorage?: new () => Storage }>('node:async_hooks');
	if(!mod?.AsyncLocalStorage) return undefined;

	const created = new mod.AsyncLocalStorage();
	holder[STORAGE_KEY] = created;
	return created;
};

const storage = create_storage();
let sync_labels: Labels = EMPTY;

export const current_labels = (): Labels => (storage ? storage.getStore() ?? EMPTY : sync_labels);

/** `fn`'i çalıştırır; içinde başlayan istekler `labels` taşır (iç çağrılar dış olanları key bazında ezer). */
export const with_labels = <T>( labels: Labels, fn: () => T ): T => {
	const merged = Object.freeze({ ...current_labels(), ...labels });
	if(storage) return storage.run(merged, fn);

	const previous = sync_labels;
	sync_labels = merged;
	try {
		return fn();
	} finally {
		sync_labels = previous;
	}
};

/** Label birleşimini string -> string'e indirger: boş değerler atılır, kalanlar string'e çevrilir. */
export const normalize_labels = ( source: unknown ): Record<string, string> => {
	const out: Record<string, string> = {};
	if(!source || typeof source !== 'object') return out;

	for(const [key, value] of Object.entries(source)) {
		if(value === null || value === undefined || value === '') continue;
		out[String(key)] = String(value);
	}
	return out;
};
