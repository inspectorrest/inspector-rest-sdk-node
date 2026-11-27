// Clock measuring how long a piece of work ran uninterrupted on the main thread. When the thread's
// CPU time is readable (`process.threadCpuUsage`, Node >= 22.19) it is used: time in which the
// operating system does not run the thread (milliseconds on a busy machine) does not count as
// SDK work. Otherwise it falls back to the wall clock.

type ThreadCpu = { threadCpuUsage?: () => { user: number; system: number } };

const proc = (globalThis as { process?: ThreadCpu }).process;
const has_thread_cpu = typeof proc?.threadCpuUsage === 'function';

/** Clock in milliseconds; only the difference of two readings is meaningful. */
export const run_clock: () => number = has_thread_cpu
	? () => {
		const usage = (proc as Required<ThreadCpu>).threadCpuUsage();
		return (usage.user + usage.system) / 1000;
	}
	: () => performance.now();
