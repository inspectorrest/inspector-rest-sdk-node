// Worker thread entry: takes over batching, serialization, compression and sending (`Transport`);
// the `WorkerPipeline` on the main thread hands it the finished records.
import { parentPort } from 'node:worker_threads';
import { create_serialize_settings } from './settings';
import { Transport } from './transport';
import type { FromWorker, ToWorker } from './worker_protocol';

const port = parentPort;
if(!port) throw new Error('worker.ts must run in a worker thread');

const send = ( message: FromWorker ): void => port.postMessage(message);

// The main thread prints the warnings.
console.warn = ( ...args: unknown[] ): void => send({ t: 'warn', message: args.map(String).join(' ') });

let transport: Transport | undefined;
let resolve_identity: ( labels: Record<string, string> ) => void = () => {};
const identity = new Promise<Record<string, string>>(( resolve ) => { resolve_identity = resolve; });
let state_timer: ReturnType<typeof setInterval> | undefined;
let last_json = '';
let last_key = '';

// The status is parsed on the main thread's event loop, so it is not sent needlessly. `key_only`:
// it goes only when the state, the shed level or `busy` changed (record messages are frequent; the
// interval carries the counters).
const post_state = ( key_only = false ): void => {
	if(!transport) return;
	const stats = transport.stats();
	const state = { status: transport.status, level: stats.shed_level, busy: transport.has_work(), stats };
	const key = `${state.status}|${state.level}|${state.busy}`;
	if(key_only && key === last_key) return;
	// An unchanged status is not sent again (the interval only matters while something moves).
	const json = JSON.stringify([state.status, state.level, state.busy, stats.sent_records, stats.queued_records, stats.in_flight, stats.dropped]);
	if(json === last_json) return;
	last_json = json;
	last_key = key;
	send({ t: 'state', state });
};

port.on('message', ( message: ToWorker ) => {
	switch(message.t) {
		case 'init': {
			const cfg = { ...message.cfg, redact_hook: undefined, error_details: undefined, fetch: undefined };
			transport = new Transport(cfg, message.origin, identity, create_serialize_settings(cfg), {
				on_dequeue: () => {},
				on_capture_stopped: () => post_state(),
				on_status: () => post_state(),
			}, message.instance_id);
			state_timer = setInterval(post_state, 100);
			return;
		}
		case 'identity':
			resolve_identity(message.labels);
			return;
		case 'recs':
			if(!transport) return;
			if(message.dropped) transport.note_dropped(message.dropped);
			for(const rec of message.recs) transport.enqueue(rec);
			post_state(true);
			return;
		case 'flush':
			void (transport?.flush() ?? Promise.resolve()).then(() => { post_state(); send({ t: 'done', id: message.id }); });
			return;
		case 'close':
			void (transport?.close() ?? Promise.resolve()).then(() => {
				if(state_timer) clearInterval(state_timer);
				post_state();
				send({ t: 'done', id: message.id });
			});
			return;
	}
});
