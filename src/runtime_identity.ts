import type * as FsPromises from 'node:fs/promises';
import type * as Os from 'node:os';
import type * as Path from 'node:path';
import type * as Url from 'node:url';
import { get_builtin, is_node } from './runtime';

// Adds three labels answering "which machine, which PACKAGE, which commit":
// `server_host`, `app_package`, `app_commit`.
//
// `app_package` / `app_commit` describe the package that calls `create_inspector(...)`, not the
// final application running it: the stack captured at creation is scanned, the first frame
// outside this package is found and the nearest `package.json` above that file wins
// (inside node_modules too). All file reads are asynchronous and done once at creation;
// nothing is read on the request path.

interface Node {
	fs: typeof FsPromises;
	os: typeof Os;
	path: typeof Path;
	url: typeof Url;
}

const load_node = (): Node | undefined => {
	if(!is_node()) return undefined;
	const fs = get_builtin<typeof FsPromises>('node:fs/promises');
	const os = get_builtin<typeof Os>('node:os');
	const path = get_builtin<typeof Path>('node:path');
	const url = get_builtin<typeof Url>('node:url');
	return fs && os && path && url ? { fs, os, path, url } : undefined;
};

const HEX40 = /^[0-9a-f]{40}$/;

const short_sha = ( sha: unknown ): string | undefined => (typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 12) : undefined);

const exists = async ( n: Node, file: string ): Promise<boolean> => {
	try {
		await n.fs.access(file);
		return true;
	} catch {
		return false;
	}
};

const read_text = async ( n: Node, file: string ): Promise<string | undefined> => {
	try {
		return await n.fs.readFile(file, 'utf8');
	} catch {
		return undefined;
	}
};

// Directory of this module: frames below it (adapters included) are "own" frames.
const OWN_DIR = typeof __dirname === 'string' ? __dirname : '';

// Extracts the file from a V8 frame line: "at fn (/path:10:5)", "at /path:10:5",
// "at async fn (file:///path:10:5)".
const parse_frame_file = ( line: string ): string | undefined => {
	const match = /^\s*at\s+(?:async\s+)?(?:.*\s+\()?(.+?):\d+:\d+\)?\s*$/.exec(line);
	return match?.[1];
};

/**
 * The first frame in `stack` outside `own_dir` that points at a real file
 * (native frames, `node:` internals and anonymous frames are skipped). `file://` URLs
 * (ESM) are converted to paths.
 */
export const find_caller_file = ( stack: string | undefined, own_dir: string = OWN_DIR ): string | undefined => {
	const n = load_node();
	if(!n || typeof stack !== 'string') return undefined;

	for(const line of stack.split('\n').slice(1)) {
		let file = parse_frame_file(line);
		if(!file || file.startsWith('node:')) continue;

		if(file.startsWith('file://')) {
			try {
				file = n.url.fileURLToPath(file);
			} catch {
				continue;
			}
		}
		if(!n.path.isAbsolute(file)) continue;

		const abs = n.path.resolve(file);
		const inside = own_dir && (abs === own_dir || abs.startsWith(own_dir + n.path.sep));
		if(!inside) return abs;
	}
	return undefined;
};

/** The nearest directory at or above `start_dir` that contains a `package.json` (node_modules included). */
export const find_package_root = async ( start_dir: string ): Promise<string | null> => {
	const n = load_node();
	if(!n) return null;

	let dir = n.path.resolve(start_dir);
	for(;;) {
		if(await exists(n, n.path.join(dir, 'package.json'))) return dir;
		const parent = n.path.dirname(dir);
		if(parent === dir) return null;
		dir = parent;
	}
};

export const read_package_name = async ( root: string ): Promise<string | undefined> => {
	const n = load_node();
	if(!n) return undefined;

	const raw = await read_text(n, n.path.join(root, 'package.json'));
	if(!raw) return undefined;
	try {
		const pkg = JSON.parse(raw) as { name?: unknown };
		return typeof pkg.name === 'string' && pkg.name ? pkg.name : undefined;
	} catch {
		return undefined;
	}
};

// A `ref` such as "refs/heads/main": the loose ref file first, then `packed-refs`.
const resolve_ref = async ( n: Node, git_dirs: string[], ref: string ): Promise<string | undefined> => {
	for(const dir of git_dirs) {
		const loose = (await read_text(n, n.path.join(dir, ref)))?.trim();
		if(loose && HEX40.test(loose)) return loose;
	}

	for(const dir of git_dirs) {
		const packed = await read_text(n, n.path.join(dir, 'packed-refs'));
		if(!packed) continue;
		for(const line of packed.split('\n')) {
			if(!line || line.startsWith('#') || line.startsWith('^')) continue;
			const [sha, name] = line.trim().split(' ');
			if(name === ref && sha && HEX40.test(sha)) return sha;
		}
	}
	return undefined;
};

// `.git` is a directory or a file containing `gitdir: <path>` (worktree, submodule).
const resolve_git_dirs = async ( n: Node, dir: string ): Promise<string[] | undefined> => {
	const dot_git = n.path.join(dir, '.git');
	let stat;
	try {
		stat = await n.fs.stat(dot_git);
	} catch {
		return undefined;
	}
	if(stat.isDirectory()) return [dot_git];

	const content = (await read_text(n, dot_git))?.trim();
	const match = content ? /^gitdir:\s*(.+)$/.exec(content) : null;
	if(!match?.[1]) return undefined;

	const git_dir = n.path.resolve(dir, match[1]);
	const dirs = [git_dir];
	const common = (await read_text(n, n.path.join(git_dir, 'commondir')))?.trim();
	if(common) dirs.push(n.path.resolve(git_dir, common));
	return dirs;
};

/**
 * Commit of the repository containing `root`. Looks at `root/.git` first, then at every parent
 * directory (packages of a monorepo have no `.git` of their own).
 */
export const read_git_commit = async ( root: string ): Promise<string | undefined> => {
	const n = load_node();
	if(!n) return undefined;

	let dir = n.path.resolve(root);
	for(;;) {
		const git_dirs = await resolve_git_dirs(n, dir);
		if(git_dirs) {
			const head = (await read_text(n, n.path.join(git_dirs[0] as string, 'HEAD')))?.trim();
			if(!head) return undefined;
			if(HEX40.test(head)) return head;
			const match = /^ref:\s*(\S+)/.exec(head);
			return match?.[1] ? resolve_ref(n, git_dirs, match[1]) : undefined;
		}
		const parent = n.path.dirname(dir);
		if(parent === dir) return undefined;
		dir = parent;
	}
};

const extract_commit_from_resolved = ( resolved: unknown ): string | undefined => {
	if(typeof resolved !== 'string') return undefined;
	const hash = resolved.lastIndexOf('#');
	if(hash === -1) return undefined;
	const candidate = resolved.slice(hash + 1);
	return HEX40.test(candidate) ? candidate : undefined;
};

/**
 * A package installed as a git dependency has no `.git`; the commit npm locked is in the `resolved`
 * field of the nearest `package-lock.json`.
 */
export const read_lockfile_commit = async ( root: string ): Promise<string | undefined> => {
	const n = load_node();
	if(!n) return undefined;

	let dir = n.path.dirname(n.path.resolve(root));
	for(;;) {
		const candidate = n.path.join(dir, 'package-lock.json');
		if(await exists(n, candidate)) {
			const raw = await read_text(n, candidate);
			if(!raw) return undefined;
			try {
				const lock = JSON.parse(raw) as { packages?: Record<string, { resolved?: unknown }> };
				const rel = n.path.relative(dir, root).split(n.path.sep).join('/');
				return extract_commit_from_resolved(lock.packages?.[rel]?.resolved);
			} catch {
				return undefined;
			}
		}
		const parent = n.path.dirname(dir);
		if(parent === dir) return undefined;
		dir = parent;
	}
};

const read_env_commit = (): string | undefined => {
	const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
	return env?.GIT_COMMIT || env?.COMMIT_SHA || env?.SOURCE_VERSION || undefined;
};

const default_caller_file = ( n: Node ): string | undefined => {
	const proc = (globalThis as { process?: { argv?: string[] } }).process;
	const entry = proc?.argv?.[1];
	return entry ? n.path.resolve(entry) : undefined;
};

const cache = new Map<string, Promise<Record<string, string>>>();

const compute = async ( n: Node, caller_file: string | undefined ): Promise<Record<string, string>> => {
	const identity: Record<string, string> = {};

	try {
		const host = n.os.hostname();
		if(host) identity.server_host = host;
	} catch { /* the label is skipped */ }

	let root: string | null = null;
	try {
		root = await find_package_root(caller_file ? n.path.dirname(caller_file) : process.cwd());
	} catch { /* env fallback below */ }

	if(root) {
		const name = await read_package_name(root);
		if(name) identity.app_package = name;
	}

	let commit: string | undefined;
	if(root) commit = (await read_git_commit(root)) ?? (await read_lockfile_commit(root));
	const short = short_sha(commit ?? read_env_commit());
	if(short) identity.app_commit = short;

	return identity;
};

/**
 * `caller_stack` must be `new Error().stack`, captured synchronously inside `create_inspector`.
 * Results are cached per calling file.
 */
export const resolve_runtime_identity = ( caller_stack?: string ): Promise<Record<string, string>> => {
	const n = load_node();
	if(!n) return Promise.resolve({});

	const caller_file = find_caller_file(caller_stack) ?? default_caller_file(n);
	const key = caller_file ?? '';
	let entry = cache.get(key);
	if(!entry) {
		entry = compute(n, caller_file).catch(() => ({}));
		cache.set(key, entry);
	}
	return entry;
};
