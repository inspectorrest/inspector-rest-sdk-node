const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
	get_runtime_identity,
	find_package_root,
	find_caller_file,
	read_package_name,
	read_git_commit,
	read_lockfile_commit,
} = require('../src/runtime_identity');

// Fixture'lar her testte kendi geçici dizininde üretilir — test/fixtures altına .git içeren
// bir klasör COMMIT ETMİYORUZ, aksi halde git onu nested repo (gitlink) sanıp bu reponun
// kendi çalışma ağacını bozar.
const make_tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'inspector-sdk-runtime-identity-'));
const write = ( root, rel, content ) => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
};

test('find_package_root: en yakın package.json\'ı döner, node_modules içinde olsa bile', () => {
	const root = make_tmp();
	try {
		write(root, 'package.json', JSON.stringify({ name: '@acme/scheduler' }));
		write(root, 'node_modules/@acme/sdk/package.json', JSON.stringify({ name: '@acme/sdk' }));
		write(root, 'node_modules/@acme/sdk/src/sdk/index.js', '');

		const found = find_package_root(path.join(root, 'node_modules/@acme/sdk/src/sdk'));
		assert.equal(found, path.join(root, 'node_modules/@acme/sdk'));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('find_package_root: giriş dosyası zaten paket köküyse doğrudan onu bulur', () => {
	const root = make_tmp();
	try {
		write(root, 'package.json', JSON.stringify({ name: '@acme/runner' }));
		write(root, 'src/index.js', '');

		assert.equal(find_package_root(path.join(root, 'src')), root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('find_package_root: hiçbir yerde package.json yoksa null döner', () => {
	const root = make_tmp();
	try {
		const nested = path.join(root, 'a/b/c');
		fs.mkdirSync(nested, { recursive: true });
		assert.equal(find_package_root(nested), null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('find_caller_file: @inspector-rest/sdk\'nın kendi frame\'lerini atlar, ilk dış çağırıcıyı döner', () => {
	// @inspector-rest/sdk'nın GERÇEK paket köküne göre frame üretiyoruz — is_own_frame OWN_ROOT'u
	// runtime_identity.js'in kendi __dirname'inden hesaplıyor, sahte "/repo/..." yolları eşleşmez.
	const own_root = path.resolve(__dirname, '..');
	const stack = [
		'Error',
		`    at module.exports (${path.join(own_root, 'src/create_inspector.js')}:21:20)`,
		`    at module.exports (${path.join(own_root, 'src/adapters/axios.js')}:22:30)`,
		'    at getClient (/repo/node_modules/@acme/http-sdk/src/client.js:25:14)',
		'    at Object.<anonymous> (/repo/app.js:10:1)',
	].join('\n');

	assert.equal(find_caller_file(stack), '/repo/node_modules/@acme/http-sdk/src/client.js');
});

test('find_caller_file: node internal ve dosyasız frame\'leri atlar', () => {
	const stack = [
		'Error',
		'    at Module._compile (node:internal/modules/cjs/loader:1105:14)',
		'    at getClient (/repo/src/client.js:25:14)',
	].join('\n');

	assert.equal(find_caller_file(stack), '/repo/src/client.js');
});

test('find_caller_file: geçersiz/eksik stack\'te undefined döner', () => {
	assert.equal(find_caller_file(undefined), undefined);
	assert.equal(find_caller_file('Error\n    at (invalid)'), undefined);
});

test('read_package_name: name alanını okur, geçersiz JSON\'da undefined döner', () => {
	const root = make_tmp();
	try {
		write(root, 'package.json', JSON.stringify({ name: '@acme/functions' }));
		assert.equal(read_package_name(root), '@acme/functions');

		const broken = make_tmp();
		try {
			write(broken, 'package.json', '{ not valid json');
			assert.equal(read_package_name(broken), undefined);
		} finally {
			fs.rmSync(broken, { recursive: true, force: true });
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_git_commit: loose ref (refs/heads/<dal>) çözülür', () => {
	const root = make_tmp();
	try {
		const sha = 'a'.repeat(40);
		write(root, '.git/HEAD', 'ref: refs/heads/main\n');
		write(root, '.git/refs/heads/main', `${sha}\n`);

		assert.equal(read_git_commit(root), sha);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_git_commit: loose ref yoksa packed-refs\'e düşer', () => {
	const root = make_tmp();
	try {
		const sha = 'b'.repeat(40);
		write(root, '.git/HEAD', 'ref: refs/heads/main\n');
		write(root, '.git/packed-refs', `# pack-refs with: peeled fully-peeled sorted\n${sha} refs/heads/main\n`);

		assert.equal(read_git_commit(root), sha);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_git_commit: detached HEAD (ham SHA) doğrudan okunur', () => {
	const root = make_tmp();
	try {
		const sha = 'c'.repeat(40);
		write(root, '.git/HEAD', `${sha}\n`);

		assert.equal(read_git_commit(root), sha);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_git_commit: .git yoksa undefined döner', () => {
	const root = make_tmp();
	try {
		assert.equal(read_git_commit(root), undefined);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_lockfile_commit: npm git bağımlılığının "resolved" URL\'inden commit çıkarır', () => {
	const root = make_tmp();
	try {
		const sha = 'd'.repeat(40);
		const pkg_dir = path.join(root, 'node_modules/@acme/sdk');
		write(root, 'package-lock.json', JSON.stringify({
			packages: {
				'node_modules/@acme/sdk': {
					version: '0.0.1',
					resolved: `git+https://github.com/acme/acme-sdk.git#${sha}`,
				},
			},
		}));
		fs.mkdirSync(pkg_dir, { recursive: true });

		assert.equal(read_lockfile_commit(pkg_dir), sha);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_lockfile_commit: eşleşen paket girdisi yoksa undefined döner', () => {
	const root = make_tmp();
	try {
		const pkg_dir = path.join(root, 'node_modules/@acme/sdk');
		write(root, 'package-lock.json', JSON.stringify({ packages: {} }));
		fs.mkdirSync(pkg_dir, { recursive: true });

		assert.equal(read_lockfile_commit(pkg_dir), undefined);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('read_lockfile_commit: lockfile hiç yoksa undefined döner', () => {
	const root = make_tmp();
	try {
		assert.equal(read_lockfile_commit(root), undefined);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('get_runtime_identity: throw etmez, çağırıcı dosyaya göre cache\'lenir, en azından server_host taşır', () => {
	const first = get_runtime_identity();
	const second = get_runtime_identity();

	assert.equal(typeof first, 'object');
	assert.equal(first.server_host, os.hostname());
	assert.equal(first, second); // aynı çağırıcı (require.main fallback) → cache'lendi
});

test('get_runtime_identity: caller_stack verilirse o dosyanın paketini kullanır', () => {
	const root = make_tmp();
	try {
		const sha = 'e'.repeat(40);
		write(root, 'package.json', JSON.stringify({ name: 'fixture-caller-package' }));
		write(root, '.git/HEAD', `${sha}\n`);
		const caller_file = path.join(root, 'src/index.js');
		write(root, 'src/index.js', '');

		const stack = `Error\n    at Object.<anonymous> (${caller_file}:1:1)`;
		const identity = get_runtime_identity(stack);

		assert.equal(identity.app_package, 'fixture-caller-package');
		assert.equal(identity.app_commit, sha.slice(0, 12));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
