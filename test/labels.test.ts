import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { current_labels, normalize_labels, with_labels } from '../src';

const root = path.resolve(__dirname, '..');
const sleep = ( ms: number ) => new Promise(( resolve ) => { setTimeout(resolve, ms); });

describe('with_labels (AsyncLocalStorage)', () => {
	it('follows the async call tree and nests', async () => {
		const seen: unknown[] = [];
		await with_labels({ a: '1' }, async () => {
			seen.push({ ...current_labels() });
			await sleep(5);
			with_labels({ b: '2' }, () => seen.push({ ...current_labels() }));
			seen.push({ ...current_labels() });
		});
		seen.push({ ...current_labels() });
		expect(seen).toEqual([{ a: '1' }, { a: '1', b: '2' }, { a: '1' }, {}]);
	});

	it('does not leak labels between concurrent flows', async () => {
		const results = await Promise.all(Array.from({ length: 20 }, ( _, i ) => with_labels({ flow: String(i) }, async () => {
			await sleep(Math.random() * 10);
			const first = current_labels().flow;
			await sleep(Math.random() * 10);
			return [first, current_labels().flow];
		})));
		results.forEach(( [first, second], i ) => {
			expect(first).toBe(String(i));
			expect(second).toBe(String(i));
		});
	});

	it('returns the callback result and rethrows', () => {
		expect(with_labels({ a: '1' }, () => 42)).toBe(42);
		expect(() => with_labels({ a: '1' }, () => { throw new Error('x'); })).toThrow('x');
		expect(current_labels()).toEqual({});
	});
});

describe('normalize_labels', () => {
	it('drops empty values and stringifies the rest', () => {
		expect(normalize_labels({ a: 1, b: true, c: '', d: null, e: undefined, f: 'x' })).toEqual({ a: '1', b: 'true', f: 'x' });
		expect(normalize_labels(null)).toEqual({});
	});
});

describe('without AsyncLocalStorage', () => {
	it('keeps labels for the synchronous part only and restores them afterwards', () => {
		const script = `
			const blocked = (name) => name === 'node:async_hooks' || name === 'async_hooks';
			const real_builtin = process.getBuiltinModule.bind(process);
			process.getBuiltinModule = (name) => (blocked(name) ? undefined : real_builtin(name));
			const Module = require('module');
			const real_load = Module._load;
			Module._load = function (request, ...rest) { if (blocked(request)) throw new Error('not available'); return real_load.call(this, request, ...rest); };
			const { with_labels, current_labels } = require('./dist/src');
			(async () => {
				const seen = [];
				const result = with_labels({ a: '1' }, () => {
					seen.push({ ...current_labels() });
					return with_labels({ b: '2' }, async () => {
						seen.push({ ...current_labels() });
						await new Promise((r) => setTimeout(r, 5));
						seen.push({ ...current_labels() });
					});
				});
				await result;
				seen.push({ ...current_labels() });
				try { with_labels({ x: '1' }, () => { throw new Error('boom'); }); } catch {}
				seen.push({ ...current_labels() });
				console.log(JSON.stringify(seen));
			})();
		`;
		const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' })) as unknown[];
		expect(out).toEqual([{ a: '1' }, { a: '1', b: '2' }, {}, {}, {}]);
	});
});
