// Ingest wire format: JSON Schema, TypeScript types and protocol constants. This file (and
// `schema/ingest.schema.json`) touches no other SDK code and no dependency, so servers that
// validate batches can import `@inspector-rest/sdk/schema` without loading the SDK.
import ingest_schema_json from '../schema/ingest.schema.json';

export const ingest_schema: Readonly<Record<string, unknown>> = ingest_schema_json;

/** Wire format version carried in `IngestEnvelope.v`. */
export const WIRE_VERSION = 1;

/** Path of the ingest endpoint on the API origin. */
export const INGEST_PATH = '/api/ingest';

/** Request header carrying the ingest key. */
export const KEY_HEADER = 'x-inspector-key';

/** Name of the multipart part holding the JSON batch (binary parts use the names in `IngestBody.part`). */
export const BATCH_PART_NAME = 'batch';

/** Error code of the 429 response sent when the monthly request limit is exhausted. */
export const QUOTA_EXCEEDED_CODE = 'quota_exceeded';

/** Error code of the 403 response sent while the organization is suspended. The SDK treats it like `quota_exceeded`. */
export const ORGANIZATION_SUSPENDED_CODE = 'organization_suspended';

export type IngestHeaders = Record<string, string | string[]>;

export interface IngestSdkInfo {
	name: string;
	version: string;
	runtime?: string | null;
}

export interface IngestDropped {
	records: number;
	text_bodies: number;
	binary_bodies: number;
}

export interface IngestError {
	phase?: string | null;
	name?: string | null;
	message?: string | null;
	code?: string | number | null;
	stack?: string | null;
	request_id?: string | null;
	status?: number | null;
	details?: unknown;
	cause?: IngestError;
	errors?: IngestError[];
}

export type IngestBodyOmitted = 'binary' | 'load' | 'too_large' | 'stream';

export interface IngestBody {
	encoding: 'utf8' | 'part' | 'none';
	size?: number | null;
	content_type?: string | null;
	text?: string;
	truncated?: boolean;
	binary?: boolean;
	part?: string;
	omitted?: IngestBodyOmitted;
}

export interface IngestRequestPart {
	headers?: IngestHeaders;
	proxy_url?: string | null;
	body?: IngestBody | null;
}

export interface IngestResponsePart {
	status?: number;
	headers?: IngestHeaders;
	duration_ms?: number | null;
	read_ms?: number | null;
	parse_ok?: boolean | null;
	body?: IngestBody | null;
}

export interface IngestRetry {
	policy?: unknown;
	stage?: string | null;
	delay_ms?: number | null;
	exhausted?: boolean | null;
}

export interface IngestAttempt {
	attempt: number;
	offset_ms?: number;
	method?: string;
	url?: string;
	request?: IngestRequestPart | null;
	response?: IngestResponsePart | null;
	retry?: IngestRetry | null;
	error?: IngestError | null;
}

export interface IngestRecord {
	request_id: string;
	started_at: number;
	in_progress: boolean;
	method: string;
	url: string;
	labels: Record<string, string>;
	outcome: 'ok' | 'error' | null;
	duration_ms: number | null;
	error?: IngestError | null;
	attempts: IngestAttempt[];
}

export interface IngestEnvelope {
	v: 1;
	sdk: IngestSdkInfo;
	sent_at: number;
	service?: string | null;
	instance_id: string;
	seq: number;
	batch_id: string;
	dropped: IngestDropped;
	records: IngestRecord[];
}

/** Success response of the ingest endpoint. */
export interface IngestResponse {
	accepted: number;
	rejected: Array<{ index: number; reason: string }>;
}
