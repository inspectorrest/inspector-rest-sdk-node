import { afterEach, beforeEach } from 'vitest';
import { create_inspector } from '../../src';
import type { Inspector, InspectorConfig } from '../../src';
import { FakeIngest } from './fake_ingest';

export const KEY = 'irk_acme_secret123';

export interface Harness {
	ingest: FakeIngest;
	make( config?: InspectorConfig ): Inspector;
}

/** Sahte ingest sunucusu + her testten sonra kapatılan inspector'lar. */
export const use_harness = ( defaults: InspectorConfig = {} ): Harness => {
	const harness: Harness = {
		ingest: undefined as unknown as FakeIngest,
		make: ( config = {} ) => {
			const inspector = create_inspector({ server_key: KEY, server_url: harness.ingest.url, auto_flush: false, flush_interval_ms: 50, ...defaults, ...config });
			created.push(inspector);
			return inspector;
		},
	};
	let created: Inspector[] = [];

	beforeEach(async () => {
		harness.ingest = await new FakeIngest().start();
		created = [];
	});
	afterEach(async () => {
		await Promise.all(created.map(( i ) => i.close()));
		await harness.ingest.stop();
	});
	return harness;
};

export const MODES = [
	{ name: 'main thread', worker_thread: false },
	{ name: 'worker thread', worker_thread: true },
] as const;
