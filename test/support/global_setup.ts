import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// The worker thread tests run the compiled worker (`dist/src/worker.js`); build it first.
export default function setup(): void {
	const root = resolve(__dirname, '../..');
	execFileSync(process.execPath, [resolve(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
}
