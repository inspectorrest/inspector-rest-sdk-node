import type { Rec } from './rec';
import type { ShedLevel } from './load';
import type { IngestDropped } from './schema';

export type Status = 'active' | 'quota_exceeded' | 'disabled' | 'closed';

export interface PipelineStats {
	captured: number;
	held_bytes: number;
	sent_records: number;
	sent_batches: number;
	rejected_records: number;
	dropped: IngestDropped;
	queued_records: number;
	in_flight: number;
	shed_level: ShedLevel;
	send_failures: number;
	/** Longest synchronous stretch the SDK ran on the application's thread (ms, wall clock). */
	max_block_ms: number;
	/** The longest thread CPU time among the same stretches (ms); the same measure as `max_block_ms` without `process.threadCpuUsage`. */
	max_block_cpu_ms: number;
}

/**
 * Everything after a request settles: queueing, batching, serialization, compression and
 * sending. Implemented in-thread (`Transport`) and on a worker thread (`WorkerPipeline`).
 */
export interface Pipeline {
	readonly status: Status;
	enqueue( rec: Rec ): void;
	/** Shed level to apply to a settled record (0..3). */
	level(): ShedLevel;
	note_dropped( d: Partial<IngestDropped> ): void;
	/** The size of a queued record changed (late events). */
	adjust_queued( delta: number ): void;
	held_bytes(): number;
	has_work(): boolean;
	flush(): Promise<void>;
	close(): Promise<void>;
	stats(): PipelineStats;
}
