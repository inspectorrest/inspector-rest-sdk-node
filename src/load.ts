// Yük bütçesi. Yakalama SDK'nın alabileceğinden fazlasına mal olacağında (ana thread'de
// serileştirmeye harcanan süre, saniyede gönderilen bayt) ya da kuyruk dolduğunda SDK,
// uygulamayı yavaşlatmak yerine işi şu sırayla bırakır (shed):
//   seviye 1: binary gövdeler, seviye 2: metin gövdeler, seviye 3: bütün kayıtlar.
// Sinyaller tembel örneklenir (timer yok): bir önceki örnekten en az WINDOW_MS sonra gelen
// her çağrı bir pencereyi kapatır.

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

	/** SDK serileştirmesine harcanan ana thread milisaniyesi. */
	add_cpu( ms: number ): void {
		this.cpu_ms += ms;
	}

	/** Ağa verilen sıkıştırılmış bayt. */
	add_wire_bytes( bytes: number ): void {
		this.wire_bytes += bytes;
	}

	/** Mevcut shed seviyesi; `fill` tutulan bayt / kuyruk sınırı (0..1). */
	level( now: number, fill: number ): ShedLevel {
		const elapsed = now - this.window_start;
		if(elapsed >= WINDOW_MS) {
			const share = this.cpu_ms / elapsed;
			const rate = (this.wire_bytes * 1000) / elapsed;
			// Yalnızca iki pencere süren yük sayılır (soğuk başlangıç ya da tek bir patlama
			// hiçbir şeyi bırakmaz); sakin bir pencere onu hemen bitirir.
			this.cpu_share = Math.min(share, this.last_share);
			this.byte_rate = Math.min(rate, this.last_rate);
			this.last_share = share;
			this.last_rate = rate;
			this.cpu_ms = 0;
			this.wire_bytes = 0;
			this.window_start = now;
		}

		// Dolan kuyruk gövdeleri bırakır (seviye 1-2) ama bütün kayıtları asla: bayt sınırına
		// ulaşılınca kuyruğun kendisi en eski kayıtları atar. Kayıtlar yalnızca CPU ya da bant
		// genişliği bütçesi aşıldığında seviye 3 ile bırakılır.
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
