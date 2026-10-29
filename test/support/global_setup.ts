import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// Worker thread testleri derlenmiş worker'ı (`dist/src/worker.js`) çalıştırır; önce onu derleyin.
export default function setup(): void {
	const root = resolve(__dirname, '../..');
	execFileSync(process.execPath, [resolve(root, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
}
