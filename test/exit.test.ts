import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeIngest, wait_for } from './support/fake_ingest';

const child_file = path.resolve(__dirname, 'fixtures/exit_child.js');

const run_child = async ( ingest: FakeIngest, mode: 'natural' | 'signal', worker: boolean, on_ready?: ( kill: ( signal: NodeJS.Signals ) => void ) => void ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
	const child = spawn(process.execPath, [child_file, ingest.url, mode, worker ? 'worker' : 'main'], { stdio: ['ignore', 'pipe', 'inherit'] });
	child.stdout.on('data', ( chunk: Buffer ) => {
		if(String(chunk).includes('ready')) on_ready?.(( signal ) => child.kill(signal));
	});
	return new Promise(( resolve ) => { child.on('exit', ( code, signal ) => resolve({ code, signal })); });
};

describe.each([{ name: 'main thread', worker: false }, { name: 'worker thread', worker: true }])('process shutdown ($name)', ({ worker }) => {
	it('flushes on beforeExit when the process ends by itself', async () => {
		const ingest = await new FakeIngest().start();
		try {
			const result = await run_child(ingest, 'natural', worker);
			expect(result.code).toBe(0);
			expect(ingest.records().map(( r ) => r.request_id).sort()).toEqual(['x1', 'x2']);
		} finally {
			await ingest.stop();
		}
	});

	it('flushes on SIGTERM and then terminates with that signal', async () => {
		const ingest = await new FakeIngest().start();
		try {
			const result = await run_child(ingest, 'signal', worker, ( kill ) => kill('SIGTERM'));
			expect(result.signal).toBe('SIGTERM');
			await wait_for(() => ingest.records().length === 2, 3000);
			expect(ingest.records().map(( r ) => r.request_id).sort()).toEqual(['x1', 'x2']);
		} finally {
			await ingest.stop();
		}
	});
});
