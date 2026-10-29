import type { ResolvedConfig } from './config';
import { normalize_labels } from './labels';
import type { SerializeSettings } from './serialize';

export const create_serialize_settings = ( cfg: ResolvedConfig ): SerializeSettings => ({
	base_labels: normalize_labels(cfg.labels),
	capture_body: cfg.capture_body,
	max_body_bytes: cfg.max_body_bytes,
	capture_binary: cfg.capture_binary,
	max_binary_bytes: cfg.max_binary_bytes,
	redact_headers: new Set(cfg.redact_headers),
	redact_fields: new Set(cfg.redact_fields),
	redact_hook: cfg.redact_hook,
	error_details: cfg.error_details,
});
