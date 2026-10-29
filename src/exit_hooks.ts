// Process kapanırken flush: `beforeExit` (event loop boşaldığında) ve SIGTERM / SIGINT.
// Sinyal dinleyicisi Node'un varsayılan "sonlandır" davranışını bastırır; bu yüzden flush
// sonrası başka dinleyici kayıtlı değilse sinyal yeniden gönderilir.
type Proc = {
	on?: ( event: string, listener: ( ...args: never[] ) => void ) => unknown;
	removeListener?: ( event: string, listener: ( ...args: never[] ) => void ) => unknown;
	listenerCount?: ( event: string ) => number;
	kill?: ( pid: number, signal: string ) => unknown;
	pid?: number;
	versions?: { node?: string };
};

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

export const install_exit_hooks = ( flush: () => Promise<void>, has_work: () => boolean ): (() => void) => {
	const proc = (globalThis as unknown as { process?: Proc }).process;
	if(!proc?.on || !proc.removeListener || !proc.versions?.node) return () => {};
	const on = proc.on.bind(proc);
	const off = proc.removeListener.bind(proc);

	const before_exit = () => {
		if(has_work()) void flush();
	};
	on('beforeExit', before_exit);

	const handlers = new Map<string, () => void>();
	for(const signal of SIGNALS) {
		const handler = () => {
			const done = () => {
				if((proc.listenerCount?.(signal) ?? 2) <= 1) {
					off(signal, handler);
					proc.kill?.(proc.pid as number, signal);
				}
			};
			flush().then(done, done);
		};
		handlers.set(signal, handler);
		on(signal, handler);
	}

	return () => {
		off('beforeExit', before_exit);
		for(const [signal, handler] of handlers) off(signal, handler);
	};
};
