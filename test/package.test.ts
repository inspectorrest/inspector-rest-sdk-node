import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const run = ( script: string ): unknown => JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' }));

describe('built package', () => {
	it('exposes the public entry points through package exports', () => {
		const out = run(`
			const sdk = require('@inspector-rest/sdk');
			const axios_adapter = require('@inspector-rest/sdk/axios');
			const reverse = require('@inspector-rest/sdk/reverse-client');
			const schema = require('@inspector-rest/sdk/schema');
			const json = require('@inspector-rest/sdk/ingest.schema.json');
			const observer = reverse({ on_request: () => 'r', on_response: () => 'p', on_body: () => 'b', on_retry: () => 't', on_error: () => 'e', on_settled: () => 's' });
			console.log(JSON.stringify({
				sdk: Object.keys(sdk).sort(),
				axios: typeof axios_adapter,
				reverse: typeof reverse,
				observer: Object.keys(observer).sort(),
				forwarded: ['on_request','on_response','on_body','on_retry','on_error','on_settled'].map((k) => observer[k]({})),
				schema: Object.keys(schema).sort(),
				schema_id: json.$id,
			}));
		`) as Record<string, unknown>;
		expect(out.sdk).toEqual(['HttpError', 'SDK_NAME', 'SDK_VERSION', 'create_inspector', 'current_labels', 'normalize_labels', 'with_labels']);
		expect(out.axios).toBe('function');
		expect(out.reverse).toBe('function');
		expect(out.observer).toEqual(['on_body', 'on_error', 'on_request', 'on_response', 'on_retry', 'on_settled']);
		expect(out.forwarded).toEqual(['r', 'p', 'b', 't', 'e', 's']);
		expect(out.schema).toEqual(expect.arrayContaining(['ingest_schema', 'INGEST_PATH', 'WIRE_VERSION', 'KEY_HEADER']));
		expect(out.schema_id).toBe('https://docs.inspector.rest/schemas/ingest.schema.json');
	});

	it('the schema entry loads nothing but the schema (no SDK code, no dependencies)', () => {
		const loaded = run(`
			require('@inspector-rest/sdk/schema');
			console.log(JSON.stringify(Object.keys(require.cache).map((f) => require('path').relative(process.cwd(), f))));
		`) as string[];
		expect(loaded.filter(( f ) => !f.startsWith('node_modules/') || f.includes('inspector')).sort()).toEqual(['dist/schema/ingest.schema.json', 'dist/src/schema.js']);
	});

	it('has no runtime dependencies', async () => {
		const pkg = (await import('../package.json')).default as Record<string, unknown>;
		expect(pkg.dependencies).toBeUndefined();
		expect((pkg.engines as { node: string }).node).toBe('>=22');
	});
});

describe('runtimes without Node globals (Workers-like)', () => {
	it('captures, compresses and sends with sync-only labels and no environment labels', () => {
		const out = run(`
			const sent = [];
			const real_fetch = globalThis.fetch;
			const fake_fetch = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return new Response('{"accepted":1,"rejected":[]}', { status: 200 }); };
			const zlib = require('node:zlib');
			const B = Buffer;
			for (const name of ['process', 'Buffer', 'setImmediate']) { try { delete globalThis[name]; } catch {} }
			const { create_inspector, with_labels } = require('./dist/src');
			(async () => {
				const inspector = create_inspector({ server_key: 'irk_acme_x', fetch: fake_fetch, labels: { env: 'edge' } });
				with_labels({ route: '/x' }, () => {
					inspector.on_request({ request_id: 'w1', method: 'GET', url: 'https://x.test/', headers: { a: 'b' } });
				});
				inspector.on_response({ request_id: 'w1', status: 200, headers: { 'content-type': 'application/json' }, duration_ms: 1 });
				inspector.on_body({ request_id: 'w1', raw_body: '{"é":1}' });
				inspector.on_settled({ request_id: 'w1', method: 'GET', url: 'https://x.test/', attempts: 1, outcome: 'ok', duration_ms: 2 });
				await inspector.flush();
				const enc = sent[0].headers['content-encoding'];
				const raw = enc === 'zstd' ? zlib.zstdDecompressSync(B.from(sent[0].body)) : zlib.gunzipSync(B.from(sent[0].body));
				const body = JSON.parse(raw.toString('utf8'));
				console.log(JSON.stringify({ url: sent[0].url, encoding: sent[0].headers['content-encoding'], labels: body.records[0].labels, text: body.records[0].attempts[0].response.body.text, runtime: body.sdk.runtime }));
				await inspector.close();
			})();
		`) as Record<string, unknown>;
		expect(out.url).toBe('https://acme.api.inspector.rest/api/ingest');
		expect(['zstd', 'gzip']).toContain(out.encoding);
		expect(out.labels).toEqual({ env: 'edge', route: '/x' });
		expect(out.text).toBe('{"é":1}');
	});
});
