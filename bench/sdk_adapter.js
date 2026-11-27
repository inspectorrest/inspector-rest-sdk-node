'use strict';
// The ONLY place that knows the SDK. load.js / run_all.js do not.
//
//   SDK_PATH=/path/to/sdk-checkout node run_all.js      # default: the repository containing bench/
//
// setup(mode, { axios_instance, server_url, overrides }) -> null (baseline) or
//   { flush(): Promise, close(): Promise, stats(): object, inspector }
const path = require('node:path');

const SDK_PATH = process.env.SDK_PATH || path.resolve(__dirname, '..');

const MODES = ['baseline', 'sdk', 'sdk_no_body', 'sdk_trunc'];

// A realistic set of user labels (runtime identity adds `server_host`, `app_package`, `app_commit`).
// BENCH_LABELS=0 turns it off.
const USER_LABELS = process.env.BENCH_LABELS === '0'
	? undefined
	: { env: 'production', region: 'eu-west-1', release: '2026.10.1' };

const load_sdk = () => ({
	create_inspector: require(path.join(SDK_PATH, 'dist/src/index.js')).create_inspector,
	instrument_axios: require(path.join(SDK_PATH, 'dist/src/adapters/axios.js')),
});

// BENCH_SDK_CONFIG='{"worker_thread":false}' merges extra SDK options (experiments).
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
