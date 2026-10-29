import { approx_size } from './bodies';
import type { IngestError } from './schema';
import type {
	BodyPayload, ErrorPayload, HeadersLike, Labels, RawBody, RequestPayload, ResponsePayload, RetryPayload, SettledPayload,
} from './types';

// Bir isteğin bellekteki kaydı. Adapter'ların yaşam döngüsü olayları referansla ona birleştirilir:
// istek sürerken hiçbir şey kopyalanmaz, encode edilmez, stringify edilmez.

export const BASE_SIZE = 768;

// Opsiyonel property'ler `declare` ile tanımlanır, atanana kadar var olmazlar:
// şimdi allocate edilecek, sonra worker'a kopyalanacak daha küçük bir nesne.
export class Att {
	n: number;
	/** Bu denemenin ilk olayındaki `performance.now()`. */
	t: number;

	declare has_req?: boolean;
	declare req_headers?: HeadersLike;
	declare proxy_url?: string | null;
	declare req_body?: RawBody;
	/** İstek gövdesi serileştirmeden önce ayrıldı (`binary`: yakalanmadı, `load`: yük bütçesi). */
	declare req_omit?: 'binary' | 'load';
	declare req_size?: number;

	declare has_res?: boolean;
	declare status?: number;
	declare res_headers?: HeadersLike;
	declare res_duration_ms?: number | null;

	declare has_body?: boolean;
	declare body_bytes?: number | null;
	declare parse_ok?: boolean | null;
	declare read_ms?: number | null;
	declare res_body?: RawBody;
	declare res_omit?: 'binary' | 'load';
	declare res_size?: number;

	declare retry?: RetryPayload | { policy?: unknown; stage?: string | null; delay_ms?: number | null; exhausted?: boolean | null };

	declare has_err?: boolean;
	declare err_phase?: string | null;
	declare err?: unknown;
	/** `err`'in serileştirilmiş hali (kayıt başka bir thread'e verilirken atanır). */
	declare err_wire?: IngestError | null;

	constructor( n: number, t: number ) {
		this.n = n;
		this.t = t;
	}

	clone(): Att {
		const copy = new Att(this.n, this.t);
		Object.assign(copy, this);
		return copy;
	}
}

/** Nihai sonuç hataysa true (sonuçlanan hata ya da istek düzeyinde hata). */
export const rec_failed = ( rec: { outcome?: string; has_err?: boolean } ): boolean => rec.outcome === 'error' || rec.has_err === true;

export class Rec {
	id: string;
	/** İstek başladığındaki `performance.now()`. */
	t0: number;
	method: string;
	url: string;
	/** İstek başladığında yakalanan label bağlamı (değişmez nesne). */
	ctx: Labels | undefined;
	attempts: Att[] = [];
	/** Tutulan yaklaşık bayt (string uzunlukları + sabit), kuyruk sınırları için kullanılır. */
	size = BASE_SIZE;
	/** İstek başlangıcı, duvar saatinde epoch ms (kayıt kuyruğa alınınca atanır). */
	started_wall = 0;
	/** Kuyruğa alındığındaki `performance.now()`. */
	t_queued = 0;

	/** Adapter düzeyi label'lar; bağlam label'larının altında yer alırlar. */
	declare lab_base?: Labels;
	declare lab?: Labels;
	declare lab_extra?: Labels[];

	/** `on_settled` tarafından atanır: `ok` | `error` (başka her değer ok sayılır). */
	declare outcome?: string;
	declare duration_ms?: number | null;
	declare settled_error?: unknown;
	declare t_settled?: number;
	/** İstek düzeyinde (denemesiz) hata, örn. bir `domain` hatası. */
	declare has_err?: boolean;
	declare err_phase?: string | null;
	declare err?: unknown;
	declare err_wire?: IngestError | null;
	/** Hiçbir denemenin hatasından farklıysa serileştirilmiş `settled.error`. */
	declare settled_error_wire?: IngestError | null;

	declare in_progress?: boolean;
	/** Bu isteğin "devam ediyor" anlık görüntüsü kuyruğa alındı. */
	declare progress_sent?: boolean;
	declare snapshot_queued?: Rec;
	declare superseded?: boolean;

	constructor( id: string, t0: number, method: string, url: string, ctx: Labels | undefined ) {
		this.id = id;
		this.t0 = t0;
		this.method = method;
		this.url = url;
		this.ctx = ctx;
	}

	add_labels( labels: Labels | undefined ): void {
		if(!labels) return;
		if(this.lab === undefined) {
			this.lab = labels;
		} else if(this.lab !== labels) {
			if(!this.lab_extra) this.lab_extra = [];
			if(this.lab_extra[this.lab_extra.length - 1] !== labels) this.lab_extra.push(labels);
		}
	}

	att( n: number ): Att {
		const list = this.attempts;
		for(let i = list.length - 1; i >= 0; i--) {
			const a = list[i] as Att;
			if(a.n === n) return a;
		}
		const created = new Att(n, performance.now());
		// Olaylar sırasız gelse bile denemeler numaraya göre sıralı kalır.
		let at = list.length;
		while(at > 0 && (list[at - 1] as Att).n > n) at--;
		list.splice(at, 0, created);
		return created;
	}

	on_request( p: RequestPayload, keep_body: boolean ): void {
		this.add_labels(p.labels);
		const a = this.att(p.attempt ?? 1);
		a.has_req = true;
		a.req_headers = p.headers;
		if(p.proxy_url != null) a.proxy_url = p.proxy_url;
		if(keep_body && p.body != null) {
			a.req_body = p.body;
			this.size += approx_size(p.body);
		}
	}

	on_response( p: ResponsePayload ): void {
		this.add_labels(p.labels);
		const a = this.att(p.attempt ?? 1);
		a.has_res = true;
		a.status = p.status;
		a.res_headers = p.headers;
		if(p.duration_ms != null) a.res_duration_ms = p.duration_ms;
	}

	on_body( p: BodyPayload, keep_body: boolean ): void {
		this.add_labels(p.labels);
		const a = this.att(p.attempt ?? 1);
		a.has_body = true;
		if(p.bytes != null) a.body_bytes = p.bytes;
		if(p.parse_ok != null) a.parse_ok = p.parse_ok;
		if(p.read_ms != null) a.read_ms = p.read_ms;
		if(keep_body && p.raw_body != null) {
			a.res_body = p.raw_body;
			this.size += approx_size(p.raw_body);
		}
	}

	on_retry( p: RetryPayload ): void {
		this.add_labels(p.labels);
		const a = this.att(p.attempt ?? 1);
		a.retry = p;
		this.size += 64;
	}

	on_error( p: ErrorPayload ): void {
		this.add_labels(p.labels);
		this.size += 256;
		if(p.attempt == null || p.phase === 'domain') {
			this.has_err = true;
			this.err_phase = p.phase;
			this.err = p.error;
			return;
		}
		const a = this.att(p.attempt);
		a.has_err = true;
		a.err_phase = p.phase;
		a.err = p.error;
	}

	on_settled( p: SettledPayload, t: number ): void {
		this.add_labels(p.labels);
		this.settle(p.outcome, p.duration_ms, p.error, t);
	}

	settle( outcome: string, duration_ms: number | null | undefined, error: unknown, t: number ): void {
		this.outcome = outcome;
		if(duration_ms != null) this.duration_ms = duration_ms;
		this.t_settled = t;
		if(error != null) {
			this.settled_error = error;
			this.size += 256;
		}
	}

	/** Gövde referanslarını bırakır (başarılı istek sonrası `on_error` kuralı, load shedding). */
	release_bodies(): number {
		let released = 0;
		for(const a of this.attempts) {
			released += approx_size(a.req_body) + approx_size(a.res_body);
			a.req_body = undefined;
			a.res_body = undefined;
		}
		this.size -= released;
		return released;
	}

	failed(): boolean {
		return rec_failed(this);
	}

	/** "Devam ediyor" raporu için dondurulmuş kopya; sonraki olaylar onu etkilemez. */
	snapshot(): Rec {
		const copy = new Rec(this.id, this.t0, this.method, this.url, this.ctx);
		if(this.lab_base) copy.lab_base = this.lab_base;
		if(this.lab) copy.lab = this.lab;
		if(this.lab_extra) copy.lab_extra = this.lab_extra.slice();
		copy.attempts = this.attempts.map(( a ) => a.clone());
		if(this.has_err) {
			copy.has_err = true;
			copy.err_phase = this.err_phase;
			copy.err = this.err;
		}
		copy.started_wall = Date.now() - (performance.now() - this.t0);
		copy.size = this.size;
		copy.in_progress = true;
		return copy;
	}
}
