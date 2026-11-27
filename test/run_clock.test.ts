import { describe, expect, it } from 'vitest';
import { run_clock } from '../src/run_clock';

const has_thread_cpu = typeof process.threadCpuUsage === 'function';

describe('run_clock', () => {
	it.skipIf(!has_thread_cpu)('counts the time the thread ran, not the time it waited', async () => {
		const c0 = run_clock();
		await new Promise(( resolve ) => { setTimeout(resolve, 60); });
		expect(run_clock() - c0).toBeLessThan(30);

		// Busy wait: CPU time advances but cannot exceed the wall time (the thread may be interrupted).
		const w1 = performance.now();
		const c1 = run_clock();
		while(performance.now() - w1 < 25) { /* busy wait */ }
		const cpu = run_clock() - c1;
		expect(cpu).toBeGreaterThan(0);
		expect(cpu).toBeLessThanOrEqual(performance.now() - w1 + 1);
	});

	it('never goes backwards', () => {
		let previous = run_clock();
		for(let i = 0; i < 1000; i++) {
			const now = run_clock();
			expect(now).toBeGreaterThanOrEqual(previous);
			previous = now;
		}
	});
});
