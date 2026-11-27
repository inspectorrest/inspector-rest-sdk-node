// Load budget. When capturing would cost more than the SDK may take (main-thread time spent
// serializing, bytes sent per second) or the queue fills up, the SDK sheds work in this order
// instead of slowing the application down:
//   level 1: binary bodies, level 2: text bodies, level 3: whole records.
// Signals are sampled lazily (no timer): every call that comes at least WINDOW_MS after the
// previous sample closes a window.

export type ShedLevel = 0 | 1 | 2 | 3;

const WINDOW_MS = 250;
const UP: number[] = [0.7, 1.0, 1.3];
const HYSTERESIS = 0.85;

export interface LoadSettings {
	max_cpu_share: number;
	max_bytes_per_second: number;
}

export class LoadBudget {
	private cpu_ms = 0;
	private wire_bytes = 0;
	private window_start: number;
	private cpu_share = 0;
	private byte_rate = 0;
	private last_share = 0;
	private last_rate = 0;
	private current: ShedLevel = 0;

	constructor( private readonly settings: LoadSettings, now: number ) {
		this.window_start = now;
	}

	/** Main-thread milliseconds spent on SDK serialization. */
	add_cpu( ms: number ): void {
		this.cpu_ms += ms;
	}

	/** Compressed bytes handed to the network. */
	add_wire_bytes( bytes: number ): void {
		this.wire_bytes += bytes;
	}

	/** Current shed level; `fill` is held bytes / queue bound (0..1). */
	level( now: number, fill: number ): ShedLevel {
		const elapsed = now - this.window_start;
		if(elapsed >= WINDOW_MS) {
			const share = this.cpu_ms / elapsed;
			const rate = (this.wire_bytes * 1000) / elapsed;
			// Only load lasting two windows counts (a cold start or a single burst
			// sheds nothing); a calm window ends it right away.
			this.cpu_share = Math.min(share, this.last_share);
			this.byte_rate = Math.min(rate, this.last_rate);
			this.last_share = share;
			this.last_rate = rate;
			this.cpu_ms = 0;
			this.wire_bytes = 0;
			this.window_start = now;
		}

		// A full queue sheds bodies (levels 1-2) but never whole records: when the byte bound is
		// reached the queue itself drops the oldest records. Records are shed with level 3 only when
		// the CPU or bandwidth budget is exceeded.
		const pressure = Math.max(
			this.cpu_share / this.settings.max_cpu_share,
			this.byte_rate / this.settings.max_bytes_per_second,
			Math.min(fill * 1.4, 1.25),
		);

		let level = this.current;
		while(level < 3 && pressure >= (UP[level] as number)) level = (level + 1) as ShedLevel;
		while(level > 0 && pressure < (UP[level - 1] as number) * HYSTERESIS) level = (level - 1) as ShedLevel;
		this.current = level;
		return level;
	}

	get snapshot(): { cpu_share: number; byte_rate: number } {
		return { cpu_share: this.cpu_share, byte_rate: this.byte_rate };
	}
}
