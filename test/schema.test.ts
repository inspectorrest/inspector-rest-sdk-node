import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import * as schema_module from '../src/schema';
import { use_harness } from './support/harness';
import { run_request } from './support/lifecycle';

const root = path.resolve(__dirname, '..');
const fixtures = ( dir: string ): Array<[string, unknown]> => fs.readdirSync(path.join(root, 'schema/fixtures', dir))
	.filter(( f ) => f.endsWith('.json'))
	.map(( f ) => [f, JSON.parse(fs.readFileSync(path.join(root, 'schema/fixtures', dir, f), 'utf8'))]);

// The same schema, but with `additionalProperties: false` everywhere: the SDK must not produce
// fields the schema does not define.
const strict = ( node: unknown ): unknown => {
	if(Array.isArray(node)) return node.map(strict);
	if(node && typeof node === 'object') {
		const out: Record<string, unknown> = {};
		for(const [key, value] of Object.entries(node)) out[key] = strict(value);
		if(out.properties && out.additionalProperties === undefined) out.additionalProperties = false;
		return out;
	}
	return node;
};

const make_validator = ( strict_mode: boolean ) => {
	const ajv = new Ajv({ allErrors: true, strict: false });
	const schema = JSON.parse(fs.readFileSync(path.join(root, 'schema/ingest.schema.json'), 'utf8')) as unknown;
	return ajv.compile((strict_mode ? strict(schema) : schema) as object);
};

describe('ingest schema', () => {
	const lenient = make_validator(false);
	const exact = make_validator(true);

	it.each(fixtures('valid'))('accepts fixture %s', ( _name, doc ) => {
		expect(lenient(doc), JSON.stringify(lenient.errors)).toBe(true);
		expect(exact(doc), JSON.stringify(exact.errors)).toBe(true);
	});

	it.each(fixtures('invalid'))('rejects fixture %s', ( _name, doc ) => {
		expect(lenient(doc)).toBe(false);
	});

	it('exports the schema and the protocol constants from @inspector-rest/sdk/schema', () => {
		expect(schema_module.ingest_schema).toEqual(JSON.parse(fs.readFileSync(path.join(root, 'schema/ingest.schema.json'), 'utf8')));
		expect(schema_module).toMatchObject({ WIRE_VERSION: 1, INGEST_PATH: '/api/ingest', KEY_HEADER: 'x-inspector-key', QUOTA_EXCEEDED_CODE: 'quota_exceeded', ORGANIZATION_SUSPENDED_CODE: 'organization_suspended', BATCH_PART_NAME: 'batch' });
	});
});

describe('what the SDK sends matches the schema', () => {
	const exact = make_validator(true);
	const h = use_harness({ worker_thread: false });

	it('validates real batches: retries, errors, bodies, binary parts, in-progress and the probe-shaped empty batch', async () => {
		const inspector = h.make({ capture_binary: true, in_progress_after_ms: 50, service: 'svc', labels: { env: 'x' } });
		run_request(inspector, 'a', { attempts: 3, labels: { op: 'z' } });
		run_request(inspector, 'b', { fail: true });
		inspector.on_request({ request_id: 'bin', method: 'GET', url: 'https://x.test/i.png', headers: {} });
		inspector.on_response({ request_id: 'bin', status: 200, headers: { 'content-type': 'image/png' }, duration_ms: 1 });
		inspector.on_body({ request_id: 'bin', raw_body: new Uint8Array([0x89, 0x50, 0xff, 0x00]) });
		inspector.on_settled({ request_id: 'bin', method: 'GET', url: 'https://x.test/i.png', attempts: 1, outcome: 'ok', duration_ms: 1 });
		inspector.on_request({ request_id: 'slow', method: 'GET', url: 'https://x.test/slow', headers: { a: 'b' } });
		inspector.on_error({ request_id: 'a', attempt: null, phase: 'domain', error: new AggregateError([new Error('m', { cause: new Error('c') })], 'agg') });
		await new Promise(( resolve ) => { setTimeout(resolve, 700); });
		await inspector.close();

		expect(h.ingest.batches.length).toBeGreaterThan(0);
		for(const batch of h.ingest.batches) {
			expect(exact(batch.envelope), JSON.stringify(exact.errors?.slice(0, 3))).toBe(true);
		}
		expect(h.ingest.records().some(( r ) => r.in_progress)).toBe(true);
		expect(h.ingest.batches.some(( b ) => b.multipart)).toBe(true);
	});
});
