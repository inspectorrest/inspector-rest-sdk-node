// `@sqaft/reverse-client`'ın `observer` seçeneğine bağlanan köprü. Motorun lifecycle
// event'lerini (`on_request`, `on_response`, `on_body`, `on_retry`, `on_error`,
// `on_settled`) inspector'a iletir. Inspector'ın ömrü (flush/close) çağırana aittir.
//
//   const inspector = create_inspector({ server_url, server_key });
//   create_client({ observer: create_reverse_client_observer(inspector) });
module.exports = ( inspector ) => ({
	on_request: ( p ) => inspector.on_request(p),
	on_response: ( p ) => inspector.on_response(p),
	on_body: ( p ) => inspector.on_body(p),
	on_retry: ( p ) => inspector.on_retry(p),
	on_error: ( p ) => inspector.on_error(p),
	on_settled: ( p ) => inspector.on_settled(p),
});
