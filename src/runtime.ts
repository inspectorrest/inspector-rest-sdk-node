// Node yerleşik modülleri çalışma anında aranır; böylece aynı bundle bunlara sahip olmayan
// runtime'larda (`nodejs_compat`siz Workers, tarayıcılar) yüklenebilir.
type Process = { getBuiltinModule?: (name: string) => unknown; versions?: { node?: string } };

const dyn_require: ((name: string) => unknown) | undefined = typeof require === 'function' ? require : undefined;

export const get_builtin = <T>( name: string ): T | undefined => {
	try {
		const proc = (globalThis as { process?: Process }).process;
		if(proc && typeof proc.getBuiltinModule === 'function') {
			const mod = proc.getBuiltinModule(name);
			if(mod) return mod as T;
		}
	} catch { /* devam et */ }

	try {
		return dyn_require?.(name) as T | undefined;
	} catch {
		return undefined;
	}
};

export const is_workers = (): boolean => (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === 'Cloudflare-Workers';

export const is_node = (): boolean => {
	const proc = (globalThis as { process?: Process }).process;
	return Boolean(proc?.versions?.node) && !is_workers();
};

export const runtime_description = (): string => {
	const proc = (globalThis as { process?: Process }).process;
	if(is_workers()) return 'cloudflare-workers';
	return proc?.versions?.node ? `node/${proc.versions.node}` : 'unknown';
};
