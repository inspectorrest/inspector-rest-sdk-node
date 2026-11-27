// Child process of exit.test.ts: records two requests, then either ends the process
// (beforeExit flush) or waits for a signal (SIGTERM flush).
const { create_inspector } = require('../../dist/src');

const [url, mode, worker] = process.argv.slice(2);
const inspector = create_inspector({ server_key: 'irk_acme_x', server_url: url, worker_thread: worker === 'worker', flush_interval_ms: 60_000 });

for (const id of ['x1', 'x2']) {
	inspector.on_request({ request_id: id, method: 'GET', url: 'https://x.test/' + id, headers: {} });
	inspector.on_settled({ request_id: id, method: 'GET', url: 'https://x.test/' + id, attempts: 1, outcome: 'ok', duration_ms: 1 });
}

if (mode === 'signal') {
	setInterval(() => {}, 1000);
	process.stdout.write('ready\n');
}
