const os = require('os');
const fs = require('fs');
const path = require('path');

// Inspector event'lerine "hangi process, hangi makine, hangi PAKET/commit'ten" sorusunu
// cevaplayan üç label'ı otomatik ekler — çağıran tarafın hiçbir şey geçirmesine gerek yok.
//
// `app_package`/`app_commit`, `create_inspector(...)` çağrısını YAPAN KODUN bulunduğu
// paketi işaret eder — onu ÇALIŞTIRAN nihai uygulamayı DEĞİL. Örn. bir SDK paketi
// `@acme/sdk` olarak gider; onu tüketen uygulamanın adı/commit'i değil. Bunun için
// `create_inspector` çağrı anında (bkz. create_inspector.js) yakalanan stack trace'te
// @inspector-rest/sdk'nın KENDİ dosyalarını atlayıp ilk dış çağırıcı frame'i bulunur; oradan
// yukarı doğru en yakın `package.json` kazanır (node_modules içinde olsa bile — asıl
// aranan tam da bu: paket npm bağımlılığı olarak kurulmuşsa nearest package.json onun
// kendi package.json'ıdır).
//
// Yalnızca Node built-in'leri (`os`/`fs`/`path`) kullanır; SDK çekirdeği bağımlılıksızdır.

const HEX40 = /^[0-9a-f]{40}$/;

// `git rev-parse --short=12 HEAD` ile aynı kırpma.
const short_sha = ( sha ) => (typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 12) : undefined);

// @inspector-rest/sdk'nın kendi paket kökü (src/ -> paket kökü). Stack trace'te bu dizinin
// altındaki frame'ler (adapter'lar dahil) "çağıran" sayılmaz, atlanır.
const OWN_ROOT = path.resolve(__dirname, '..');

const is_own_frame = ( abs_file ) => abs_file === OWN_ROOT || abs_file.startsWith(OWN_ROOT + path.sep);

// V8 stack frame satırından dosya yolunu çıkarır: hem "at fn (/path:10:5)" hem
// "at /path:10:5" biçimlerini kapsar.
const parse_stack_frame_file = ( line ) => {
	const match = /^\s*at\s+(?:.*\s+\()?(.+?):\d+:\d+\)?\s*$/.exec(line);
	return match ? match[1] : undefined;
};

// `stack`'i baştan tarar (ilk satır "Error" başlığıdır, atlanır); @inspector-rest/sdk'nın kendi
// frame'lerini ve dosya olmayan girdileri (native/internal) geçip İLK dış çağırıcı dosyayı
// döner. Bu, `create_inspector(...)` (bkz. o dosyadaki `new Error().stack`)
// SENKRON çağrıldığı anda yakalanan bir stack olmalı — event emit anında (request/response
// akışı içinde) çağıranın orijinal call stack'i artık mevcut olmaz.
const find_caller_file = ( stack ) => {
	if(typeof stack !== 'string') return undefined;

	for(const line of stack.split('\n').slice(1)) {
		const file = parse_stack_frame_file(line);
		if(!file || file.startsWith('node:') || file.includes('internal/')) continue;

		let abs;
		try {
			abs = path.resolve(file);
		} catch {
			continue;
		}

		if(!is_own_frame(abs)) return abs;
	}

	return undefined;
};

// `start_dir`'den dosya sistemi köküne kadar yukarı yürür, İLK (en yakın) `package.json`'ı
// taşıyan dizini döner — node_modules içinde olsa bile. Amaç "uygulama kökü" değil,
// "bu kodu yazan/barındıran paket": `create_inspector` çağrısı node_modules/@acme/sdk
// içinden geliyorsa aranan da tam olarak o paketin package.json'ıdır.
const find_package_root = ( start_dir ) => {
	let dir = path.resolve(start_dir);
	let prev = null;

	while(dir !== prev) {
		if(fs.existsSync(path.join(dir, 'package.json'))) return dir;
		prev = dir;
		dir = path.dirname(dir);
	}

	return null;
};

const read_package_name = ( root ) => {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
		return typeof pkg.name === 'string' && pkg.name ? pkg.name : undefined;
	} catch {
		return undefined;
	}
};

// `ref` (ör. "refs/heads/main") önce loose ref dosyasından, orada yoksa `packed-refs`'ten
// çözülür (bir dal uzun süredir push edilmemişse git onu packed-refs'e taşıyabilir).
const resolve_ref = ( git_dir, ref ) => {
	try {
		const sha = fs.readFileSync(path.join(git_dir, ref), 'utf8').trim();
		if(HEX40.test(sha)) return sha;
	} catch { /* loose ref yok, packed-refs'e düş */ }

	try {
		const packed = fs.readFileSync(path.join(git_dir, 'packed-refs'), 'utf8');
		for(const line of packed.split('\n')) {
			if(!line || line.startsWith('#') || line.startsWith('^')) continue;
			const [ sha, r ] = line.trim().split(' ');
			if(r === ref && HEX40.test(sha)) return sha;
		}
	} catch { /* packed-refs de yok */ }

	return undefined;
};

// `.git/HEAD` ya doğrudan ham SHA'dır (detached HEAD) ya da `ref: refs/heads/<dal>` işaret
// eder. Her ikisi de olmayabilir (ör. .git dizinsiz bir Docker image'ı, ya da npm'in git
// bağımlılığı olarak kurduğu bir paket — aşağıya bkz.) — o durumda `undefined` döner.
const read_git_commit = ( root ) => {
	try {
		const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim();
		if(HEX40.test(head)) return head;

		const match = /^ref:\s*(\S+)/.exec(head);
		return match ? resolve_ref(path.join(root, '.git'), match[1]) : undefined;
	} catch {
		return undefined;
	}
};

// `start_dir`'den yukarı yürüyüp ilk `filename`'i taşıyan dizini/dosyayı döner.
const find_ancestor_file = ( start_dir, filename ) => {
	let dir = path.resolve(start_dir);
	let prev = null;

	while(dir !== prev) {
		const candidate = path.join(dir, filename);
		if(fs.existsSync(candidate)) return candidate;
		prev = dir;
		dir = path.dirname(dir);
	}

	return undefined;
};

// npm'in git bağımlılıkları için ürettiği "resolved" URL'i (ör.
// "git+https://...@github.com/acme/acme-sdk.git#a538970...") her zaman kurulan
// tam commit SHA'sını son '#'den sonra taşır — kilitlenmiş sürüm budur.
const extract_commit_from_resolved = ( resolved ) => {
	if(typeof resolved !== 'string') return undefined;

	const hash_index = resolved.lastIndexOf('#');
	if(hash_index === -1) return undefined;

	const candidate = resolved.slice(hash_index + 1);
	return HEX40.test(candidate) ? candidate : undefined;
};

// `root` npm tarafından bir git bağımlılığı olarak kurulmuşsa (ör. node_modules/@acme/sdk)
// kendi `.git`'i YOKTUR — npm git bağımlılıklarını .git'siz düz kopya olarak yerleştirir.
// Böyle bir paketin GERÇEKTEN hangi commit'te kilitlendiğini bulmanın tek yolu, en yakın
// `package-lock.json`'da o paketin node_modules yolu için tutulan "resolved" alanıdır.
const read_lockfile_commit = ( root ) => {
	try {
		const lockfile = find_ancestor_file(path.dirname(root), 'package-lock.json');
		if(!lockfile) return undefined;

		const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
		const rel = path.relative(path.dirname(lockfile), root).split(path.sep).join('/');

		return extract_commit_from_resolved(lock.packages?.[rel]?.resolved);
	} catch {
		return undefined;
	}
};

// `.git` de yok, lockfile'da da bulunamadıysa (ör. kaynak .git'siz kopyalanmış bir deploy
// image'ı) yaygın CI/PaaS env değişkenlerine düşülür. Hiçbiri yoksa `app_commit` label'ı
// basitçe gönderilmez.
const read_env_commit = () => process.env.GIT_COMMIT || process.env.COMMIT_SHA || process.env.SOURCE_VERSION || undefined;

const default_caller_file = () => {
	try {
		const entry = require.main?.filename || process.argv[1];
		return entry ? path.resolve(entry) : undefined;
	} catch {
		return undefined;
	}
};

const identity_cache = new Map();

// Aynı çağırıcı dosya için tekrar tekrar hesaplamamak adına (bir paket `create_inspector`'ı
// birden çok kez çağırabilir) çağırıcı dosya yoluna göre cache'lenir.
const compute = ( caller_file ) => {
	const identity = {};

	try {
		const host = os.hostname();
		if(host) identity.server_host = host;
	} catch { /* ortam bilgisi alınamadı, label atlanır */ }

	let root = null;
	try {
		root = find_package_root(caller_file ? path.dirname(caller_file) : process.cwd());
	} catch { /* atlanır, aşağıda env fallback denenir */ }

	if(root) {
		const name = read_package_name(root);
		if(name) identity.app_package = name;
	}

	const commit = short_sha((root && (read_git_commit(root) || read_lockfile_commit(root))) || read_env_commit());
	if(commit) identity.app_commit = commit;

	return identity;
};

// `caller_stack`, `create_inspector(...)`'ın SENKRON çağrıldığı anda yakalanmış
// `new Error().stack` olmalı (bkz. create_inspector.js) — event emit zamanında
// çağıranın orijinal stack'i kaybolmuş olur. Verilmezse (ör. testte doğrudan çağrılırsa)
// `require.main`'e düşülür.
const get_runtime_identity = ( caller_stack ) => {
	const caller_file = find_caller_file(caller_stack) || default_caller_file();
	const key = caller_file || '';

	if(!identity_cache.has(key)) identity_cache.set(key, compute(caller_file));
	return identity_cache.get(key);
};

module.exports = {
	get_runtime_identity,
	// Aşağıdakiler yalnızca test için export edilir — saf fonksiyonlar, gerçek fixture
	// dizinleri üzerinde çalıştırılır (require.main/process.cwd() mock'lanmaz).
	find_package_root,
	find_caller_file,
	read_package_name,
	read_git_commit,
	read_lockfile_commit,
};
