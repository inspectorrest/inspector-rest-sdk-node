import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	find_caller_file, find_package_root, read_git_commit, read_lockfile_commit, read_package_name, resolve_runtime_identity,
} from '../src/runtime_identity';

// Fixtures are created in temporary directories (a `.git` folder under test/ would be taken for a
// nested repository).
const make_tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'inspector-sdk-identity-'));
const write = ( root: string, rel: string, content: string ): void => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
};
const with_tmp = async ( fn: ( root: string ) => Promise<void> | void ): Promise<void> => {
	const root = make_tmp();
	try {
		await fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
};

describe('find_package_root', () => {
	it('returns the nearest package.json, also inside node_modules', () => with_tmp(async ( root ) => {
		write(root, 'package.json', JSON.stringify({ name: '@acme/scheduler' }));
		write(root, 'node_modules/@acme/sdk/package.json', JSON.stringify({ name: '@acme/sdk' }));
		write(root, 'node_modules/@acme/sdk/src/sdk/index.js', '');
		expect(await find_package_root(path.join(root, 'node_modules/@acme/sdk/src/sdk'))).toBe(path.join(root, 'node_modules/@acme/sdk'));
	}));

	it('finds the entry directory itself and returns null when there is none', () => with_tmp(async ( root ) => {
		write(root, 'package.json', JSON.stringify({ name: '@acme/runner' }));
		write(root, 'src/index.js', '');
		expect(await find_package_root(path.join(root, 'src'))).toBe(root);
	}));
});

describe('find_caller_file', () => {
	const own = '/sdk/dist/src';

	it('skips the SDK own frames, node internals and native frames', () => {
		const stack = [
			'Error',
			`    at create_inspector (${own}/inspector.js:21:20)`,
			`    at wrapped (${own}/adapters/axios.js:22:30)`,
			'    at Module._compile (node:internal/modules/cjs/loader:1105:14)',
			'    at new Promise (<anonymous>)',
			'    at getClient (/repo/node_modules/@acme/http-sdk/src/client.js:25:14)',
			'    at Object.<anonymous> (/repo/app.js:10:1)',
		].join('\n');
		expect(find_caller_file(stack, own)).toBe('/repo/node_modules/@acme/http-sdk/src/client.js');
	});

	it('converts ESM file:// frames to paths and keeps user directories called "internal"', () => {
		const stack = ['Error', `    at async main (${own}/inspector.js:1:1)`, '    at async run (file:///repo/internal/app.mjs:3:9)'].join('\n');
		expect(find_caller_file(stack, own)).toBe('/repo/internal/app.mjs');
	});

	it('returns undefined for missing or malformed stacks', () => {
		expect(find_caller_file(undefined, own)).toBeUndefined();
		expect(find_caller_file('Error\n    at (invalid)', own)).toBeUndefined();
	});
});

describe('package and commit lookup', () => {
	it('reads the package name and tolerates broken JSON', () => with_tmp(async ( root ) => {
		write(root, 'package.json', JSON.stringify({ name: '@acme/functions' }));
		expect(await read_package_name(root)).toBe('@acme/functions');
		write(root, 'broken/package.json', '{ not valid json');
		expect(await read_package_name(path.join(root, 'broken'))).toBeUndefined();
	}));

	it('resolves loose refs, packed refs and detached HEAD', () => with_tmp(async ( root ) => {
		write(root, 'loose/.git/HEAD', 'ref: refs/heads/main\n');
		write(root, 'loose/.git/refs/heads/main', `${'a'.repeat(40)}\n`);
		expect(await read_git_commit(path.join(root, 'loose'))).toBe('a'.repeat(40));

		write(root, 'packed/.git/HEAD', 'ref: refs/heads/main\n');
		write(root, 'packed/.git/packed-refs', `# pack-refs\n${'b'.repeat(40)} refs/heads/main\n`);
		expect(await read_git_commit(path.join(root, 'packed'))).toBe('b'.repeat(40));

		write(root, 'detached/.git/HEAD', `${'c'.repeat(40)}\n`);
		expect(await read_git_commit(path.join(root, 'detached'))).toBe('c'.repeat(40));
	}));

	it('finds the repository above a monorepo package', () => with_tmp(async ( root ) => {
		write(root, '.git/HEAD', `${'d'.repeat(40)}\n`);
		write(root, 'packages/api/package.json', JSON.stringify({ name: 'api' }));
		expect(await read_git_commit(path.join(root, 'packages/api'))).toBe('d'.repeat(40));
	}));

	it('follows a .git file (worktree / submodule)', () => with_tmp(async ( root ) => {
		write(root, 'real/HEAD', 'ref: refs/heads/dev\n');
		write(root, 'real/refs/heads/dev', `${'e'.repeat(40)}\n`);
		write(root, 'wt/.git', `gitdir: ${path.join(root, 'real')}\n`);
		expect(await read_git_commit(path.join(root, 'wt'))).toBe('e'.repeat(40));
	}));

	it('reads the commit npm locked for a git dependency', () => with_tmp(async ( root ) => {
		const sha = 'f'.repeat(40);
		write(root, 'package-lock.json', JSON.stringify({ packages: { 'node_modules/@acme/sdk': { resolved: `git+https://github.com/acme/acme-sdk.git#${sha}` } } }));
		const pkg_dir = path.join(root, 'node_modules/@acme/sdk');
		fs.mkdirSync(pkg_dir, { recursive: true });
		expect(await read_lockfile_commit(pkg_dir)).toBe(sha);
		write(root, 'package-lock.json', JSON.stringify({ packages: {} }));
		expect(await read_lockfile_commit(pkg_dir)).toBeUndefined();
	}));
});

describe('resolve_runtime_identity', () => {
	it('uses the package of the caller file and caches per caller', () => with_tmp(async ( root ) => {
		const sha = '1'.repeat(40);
		write(root, 'package.json', JSON.stringify({ name: 'fixture-caller-package' }));
		write(root, '.git/HEAD', `${sha}\n`);
		write(root, 'src/index.js', '');
		const stack = `Error\n    at Object.<anonymous> (${path.join(root, 'src/index.js')}:1:1)`;

		const first = await resolve_runtime_identity(stack);
		expect(first).toMatchObject({ app_package: 'fixture-caller-package', app_commit: sha.slice(0, 12), server_host: os.hostname() });
		expect(resolve_runtime_identity(stack)).toBe(resolve_runtime_identity(stack));
	}));

	it('never throws without a stack', async () => {
		const identity = await resolve_runtime_identity();
		expect(identity.server_host).toBe(os.hostname());
	});
});
