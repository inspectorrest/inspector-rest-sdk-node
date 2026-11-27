import type { ResolvedConfig } from './config';
import type { ShedLevel } from './load';
import type { PipelineStats, Status } from './pipeline';
import type { Rec } from './rec';
import type { IngestDropped } from './schema';

// Messages between the main thread (`WorkerPipeline`) and the worker (`worker.ts`).

export type SerializableConfig = Omit<ResolvedConfig, 'redact_hook' | 'error_details' | 'fetch'>;

export type ToWorker =
	| { t: 'init'; cfg: SerializableConfig; origin: string; instance_id: string }
	| { t: 'identity'; labels: Record<string, string> }
	| { t: 'recs'; recs: Rec[]; dropped?: Partial<IngestDropped> }
	| { t: 'flush'; id: number }
	| { t: 'close'; id: number };

export interface WorkerState {
	status: Status;
	level: ShedLevel;
	/** Records waiting to be sent or on their way. */
	busy: boolean;
	stats: PipelineStats;
}

export type FromWorker =
	| { t: 'state'; state: WorkerState }
	| { t: 'done'; id: number }
	| { t: 'warn'; message: string };
