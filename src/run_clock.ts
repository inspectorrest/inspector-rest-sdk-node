// Ana thread'de kesintisiz çalışan bir işin süresini ölçen saat. Thread'in CPU süresi okunabiliyorsa
// (`process.threadCpuUsage`, Node >= 22.19) o kullanılır: işletim sistemi thread'i bir süre
// çalıştırmayınca (yoğun makinede ms'lerce sürebilir) geçen süre SDK'nın çalışması sayılmaz. Yoksa
// duvar saatine düşülür.

type ThreadCpu = { threadCpuUsage?: () => { user: number; system: number } };

const proc = (globalThis as { process?: ThreadCpu }).process;
const has_thread_cpu = typeof proc?.threadCpuUsage === 'function';

/** Milisaniye cinsinden saat; yalnızca iki okumanın farkı anlamlıdır. */
export const run_clock: () => number = has_thread_cpu
	? () => {
		const usage = (proc as Required<ThreadCpu>).threadCpuUsage();
		return (usage.user + usage.system) / 1000;
	}
	: () => performance.now();
