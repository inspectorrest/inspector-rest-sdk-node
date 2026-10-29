'use strict';
// SDK'yı bilen TEK yer. load.js / run_all.js bilmez.
//
//   SDK_PATH=/path/to/sdk-checkout node run_all.js      # varsayılan: bench/'i içeren repository
//
// setup(mode, { axios_instance, server_url, overrides }) -> null (baseline) veya
//   { flush(): Promise, close(): Promise, stats(): object, inspector }
const path = require('node:path');

const SDK_PATH = process.env.SDK_PATH || path.resolve(__dirname, '..');

const MODES = ['baseline', 'sdk', 'sdk_no_body', 'sdk_trunc'];

// Gerçekçi bir kullanıcı label kümesi (runtime identity `server_host`, `app_package`, `app_commit` ekler).
// BENCH_LABELS=0 bunu kapatır.
const USER_LABELS = process.env.BENCH_LABELS === '0'
	? undefined
	: { env: 'production', region: 'eu-west-1', release: '2026.10.1' };

const load_sdk = () => ({
	create_inspector: require(path.join(SDK_PATH, 'dist/src/index.js')).create_inspector,
	instrument_axios: require(path.join(SDK_PATH, 'dist/src/adapters/axios.js')),
});

// BENCH_SDK_CONFIG='{"worker_thread":false}' ek SDK seçeneklerini birleştirir (deneyler).
const EXTRA = process.env.BENCH_SDK_CONFIG ? JSON.parse(process.env.BENCH_SDK_CONFIG) : {};

const sdk_config = ( mode, server_url, overrides = {} ) => {
	const config = { server_url, server_key: 'irk_test_x', service: 'bench', labels: USER_LABELS, auto_flush: false, ...EXTRA, ...overrides };
	if(mode === 'sdk_no_body') config.capture_body = 'never';
	if(mode === 'sdk_trunc') config.max_body_bytes = 10240;
	return config;
};

const setup = ( mode, { axios_instance, server_url, overrides } ) => {
	if(mode === 'baseline') return null;

	const { create_inspector, instrument_axios } = load_sdk();
	const inspector = create_inspector(sdk_config(mode, server_url, overrides));
	instrument_axios(axios_instance, inspector);

	return {
		flush: () => inspector.flush(),
		close: () => inspector.close(),
		stats: () => inspector.stats(),
		inspector,
	};
};

module.exports = { SDK_PATH, MODES, setup, load_sdk, sdk_config };
