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
	/** SDK'nın uygulamanın thread'inde çalıştığı en uzun senkron süre (ms, duvar saati). */
	max_block_ms: number;
	/** Aynı süreler arasında thread CPU süresi en uzun olan (ms); `process.threadCpuUsage` yoksa `max_block_ms` ile aynı ölçüdür. */
	max_block_cpu_ms: number;
}

/**
 * Bir istek sonuçlandıktan sonraki her şey: kuyruğa alma, batch'leme, serileştirme, sıkıştırma ve
 * gönderme. Thread içinde (`Transport`) ve worker thread'de (`WorkerPipeline`) uygulanır.
 */
export interface Pipeline {
	readonly status: Status;
	enqueue( rec: Rec ): void;
	/** Sonuçlanan kayda uygulanacak shed seviyesi (0..3). */
	level(): ShedLevel;
	note_dropped( d: Partial<IngestDropped> ): void;
	/** Kuyruktaki bir kaydın boyutu değişti (geç gelen olaylar). */
	adjust_queued( delta: number ): void;
	held_bytes(): number;
	has_work(): boolean;
	flush(): Promise<void>;
	close(): Promise<void>;
	stats(): PipelineStats;
}
