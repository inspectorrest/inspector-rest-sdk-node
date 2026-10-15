const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const src = path.join(root, 'src');

// Workers/tarayıcıya giden dosyalar Node'a özgü hiçbir şeye bağlanmamalı. Yalnızca
// `platform/node.js` ve onun kullandığı `runtime_identity.js` Node modülleri kullanabilir.
test('platformdan bağımsız dosyalar Node çekirdek modülü ve Buffer/process kullanmaz', () => {
	const node_only = new Set([ 'platform/node.js', 'runtime_identity.js' ]);
	const files = [ ...walk(''), ...walk('adapters'), ...walk('platform') ]
		.filter(( file ) => !node_only.has(file));

	const forbidden = [
		[ /\bprocess\./, 'process' ],
		[ /\bBuffer\b/, 'Buffer' ],
		[ /require\(\s*['"]node:/, 'node: import' ],
		[ /require\(\s*['"](fs|os|path|crypto|async_hooks|http|https|net|tls|child_process|stream|util)['"]/, 'Node core module' ],
	];
	for(const file of files) {
		const code = fs.readFileSync(path.join(src, file), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
		for(const [ pattern, label ] of forbidden) assert.ok(!pattern.test(code), `${file}: ${label} kullanıyor`);
	}
});

// `workerd` / `worker` / `browser` koşullarında universal platform yüklenir: otomatik ortam
// label'ları yoktur, label bağlamı async fonksiyonlar için promise sonuçlanana kadar sürer.
test('universal platform: with_labels async akışta çalışır, ortam label\'ı eklenmez', () => {
	const script = `
		const { create_inspector, with_labels, current_labels } = require('./src');
		(async () => {
			const seen = [];
			await with_labels({ a: '1' }, async () => {
				seen.push(current_labels());
				await new Promise((r) => setTimeout(r, 5));
				seen.push(with_labels({ b: '2' }, () => current_labels()));
			});
			seen.push(current_labels());

			const sent = [];
			global.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
			const inspector = create_inspector({ server_url: 'http://x.test', server_key: 'k', labels: { env: 'e' } });
			inspector.on_request({ request_id: 'r', attempt: 1, method: 'GET', url: 'u', headers: {} });
			await inspector.close();
			console.log(JSON.stringify({ seen, labels: sent[0].events[0].labels }));
		})();
	`;

	for(const condition of [ 'workerd', 'worker', 'browser' ]) {
		const out = JSON.parse(execFileSync(process.execPath, [ '--conditions', condition, '-e', script ], { cwd: root, encoding: 'utf8' }));
		assert.deepEqual(out.seen, [ { a: '1' }, { a: '1', b: '2' }, {} ], condition);
		assert.deepEqual(out.labels, { env: 'e' }, condition);
	}
});

test('node platform: ortam label\'ları eklenir', () => {
	const script = `
		const { create_inspector } = require('./src');
		(async () => {
			const sent = [];
			global.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
			const inspector = create_inspector({ server_url: 'http://x.test', server_key: 'k' });
			inspector.on_request({ request_id: 'r', attempt: 1, method: 'GET', url: 'u', headers: {} });
			await inspector.close();
			console.log(JSON.stringify(sent[0].events[0].labels));
		})();
	`;
	const labels = JSON.parse(execFileSync(process.execPath, [ '-e', script ], { cwd: root, encoding: 'utf8' }));
	assert.equal(labels.app_package, '@inspector-rest/sdk');
	assert.ok(labels.server_host);
});

function walk( dir ) {
	return fs.readdirSync(path.join(src, dir), { withFileTypes: true })
		.filter(( entry ) => entry.isFile() && entry.name.endsWith('.js'))
		.map(( entry ) => path.posix.join(dir, entry.name));
}
