# @sqaft/inspector-sdk

HTTP client'lardan [`@sqaft/inspector-api`](../sqaft-inspector-api)'ye istek/yanıt event'leri gönderen SDK. Node ve PHP tarafı aynı repoda durur.

| Client | Paket | Giriş noktası |
|---|---|---|
| `@sqaft/reverse-client` | `@sqaft/inspector-sdk` | `@sqaft/inspector-sdk/reverse-client` |
| axios | `@sqaft/inspector-sdk` | `@sqaft/inspector-sdk/axios` |
| PHP Guzzle | `sqaft/inspector-sdk` | `Sqaft\InspectorSdk\GuzzleMiddleware` |

Kurulum (git bağımlılığı): `npm install git+https://github.com/sqaft/sqaft-inspector-sdk.git` / composer'da `vcs` repository olarak `https://github.com/sqaft/sqaft-inspector-sdk.git`.

## Node

```js
const { create_inspector, with_labels } = require('@sqaft/inspector-sdk');

const inspector = create_inspector({
	server_url: 'https://inspector-api.example.com',
	server_key: process.env.INSPECTOR_KEY,
	service: 'billing',
	labels: { env: 'prod' },
});

// ... uygulama kapanırken
await inspector.close();
```

`create_inspector` config'i:

| Anahtar | Varsayılan | Açıklama |
|---|---|---|
| `server_url` | — (zorunlu) | Inspector API adresi. Event'ler `{origin}/api/ingest`'e gider. |
| `server_key` | — | `x-inspector-key` header'ı (API'deki `INSPECTOR_KEY`). |
| `service` | — | Event'lere eklenen servis adı. |
| `labels` | `{}` | Her event'e eklenen sabit label'lar. |
| `capture_body` | `true` | `false` ise istek/yanıt gövdeleri gönderilmez. |
| `max_body_bytes` | kapalı | Verilirse gövdeler bu boyuta kırpılır, event'e `body_truncated: true` eklenir. |
| `error_details` | — | `(err) => object`: hatanın kendi alanlarını `error.details` olarak ekler. Fırlatırsa yutulur. |
| `batch_size` | `50` | Bu kadar event birikince flush edilir. |
| `flush_interval_ms` | `500` | Kuyruğun en geç bu sürede flush edilmesi. |
| `max_queue` | `5000` | Aşılınca en eski event'ler düşer ve `dropped` sayacı artar. |
| `timeout_ms` | `5000` | Gönderim zaman aşımı. |
| `failure_threshold` / `circuit_open_ms` | `3` / `30000` | Art arda bu kadar hatadan sonra devre bu süre açık kalır; istekler etkilenmez. |

Gönderim hataları isteği etkilemez: ağ hatası ve 5xx/408/429 cevaplarında batch kuyruğun başına geri konur, art arda `failure_threshold` hatadan sonra devre açılır. Diğer 4xx cevapları (geçersiz gövde, yanlış `server_key`) tekrar denemekle düzelmediği için batch atılır, event sayısı bir sonraki başarılı batch'te `dropped` olarak bildirilir.

### `@sqaft/reverse-client`

```js
const { create_client } = require('@sqaft/reverse-client');
const create_reverse_client_observer = require('@sqaft/inspector-sdk/reverse-client');

const client = create_client({ observer: create_reverse_client_observer(inspector) });
```

Inspector'ın ömrü (`flush`/`close`) çağırana aittir; `client.dispose()` onu kapatmaz.

### axios

```js
const instrument_axios = require('@sqaft/inspector-sdk/axios');

const eject = instrument_axios(axios, inspector, { labels: { service: 'billing' } });

axios.get(url, { inspector_labels: { op: 'list' } });
```

`request`, `response`, `body`, `error` (`phase`: `http` veya `network`) ve `settled` event'leri üretilir. Axios'un kendi retry'ı olmadığı için `retry` event'i yoktur, `attempt` her zaman 1'dir. Dönen fonksiyon interceptor'ları kaldırır.

## PHP

```php
use GuzzleHttp\Client;
use GuzzleHttp\HandlerStack;
use Sqaft\InspectorSdk\GuzzleMiddleware;
use Sqaft\InspectorSdk\Inspector;
use Sqaft\InspectorSdk\Labels;

$inspector = new Inspector([
    'server_url' => 'https://inspector-api.example.com',
    'server_key' => getenv('INSPECTOR_KEY'),
    'service' => 'billing',
]);

$stack = HandlerStack::create();
$stack->push(GuzzleMiddleware::create($inspector, ['labels' => ['env' => 'prod']]));
$client = new Client(['handler' => $stack]);

Labels::with(['op' => 'list'], fn () => $client->get($url, ['inspector_labels' => ['call' => 'x']]));
```

Config anahtarları Node ile aynıdır (`timeout`, `circuit_open_seconds` saniye cinsindendir; `flush_interval_ms` yoktur). PHP'de arka plan iş parçacığı olmadığı için event'ler `batch_size` dolunca, `flush()`/`close()` çağrılınca ve process kapanırken gönderilir. 4xx/5xx yanıtlar `error` (`phase: http`) ve `settled(outcome: error)` olarak bildirilir.

`$stack->push(...)` gönderim öncesi son halini (Content-Length, çerezler dahil) görür ve her yönlendirme adımını ayrı istek sayar; `$stack->unshift(...)` yönlendirmeler sonrası mantıksal isteği görür.

## Çalışma zamanları

Node tarafı Node ≥ 20, Cloudflare Workers ve tarayıcıda aynı kodla çalışır (çekirdek ve axios adapter'ı yalnızca Web API'leri kullanır); çalışma zamanına bağlı kısım `package.json` `imports` ile (`#platform`) seçilir:

| Koşul | Platform | Fark |
|---|---|---|
| varsayılan (Node) | `src/platform/node.js` | `with_labels` AsyncLocalStorage'dır (paketin birden çok kopyası arasında da paylaşılır); `server_host` / `app_package` / `app_commit` otomatik eklenir. |
| `workerd` / `worker` / `browser` | `src/platform/universal.js` | AsyncLocalStorage olmadığı için `with_labels` bir yığındır: `fn` (async ise promise sonuçlanana kadar) çalışırken başlatılan istekler label'ları taşır; eşzamanlı akışlarda en içteki bağlam kazanır, kesin ayrım için `inspector_labels` kullanın. Otomatik ortam label'ları yoktur. |

Aynı axios mantığıyla (`@sqaft/inspector-sdk/axios`) her çalışma zamanında istek izlenebilir; PHP için `Sqaft\InspectorSdk\GuzzleMiddleware` ya da (enjekte edilen client'lara middleware eklenemiyorsa) `Inspector`'ın `onRequest` / `onResponse` / `onBody` / `onError` / `onSettled` metotları doğrudan kullanılır.

## Label'lar

Label'lar key bazında birleşir; sonraki, önceki key'i ezer. Değerler string'e çevrilir, boş/null olanlar düşer.

1. Otomatik label'lar (aşağıdaki tablo)
2. `create_inspector({ labels })` / `new Inspector(['labels' => ...])`
3. `with_labels(labels, fn)` (Node, AsyncLocalStorage) / `Labels::with(labels, fn)` (PHP) bağlamı
4. Adapter'ın istek bazlı label'ları: reverse-client `identify()` + `options.labels`, axios/Guzzle `inspector_labels`

| Label | Değer |
|---|---|
| `server_host` | `os.hostname()` / `gethostname()` |
| `app_package` | `create_inspector`'ı / `new Inspector`'ı çağıran kodun bulunduğu paketin `package.json` / `composer.json` adı (en yakın dosya kazanır, `node_modules`/`vendor` içinde olsa bile). |
| `app_commit` | Aynı paketin 12 haneli commit'i. Node: `.git/HEAD` → en yakın `package-lock.json`'daki git `resolved` alanı → `GIT_COMMIT` / `COMMIT_SHA` / `SOURCE_VERSION`. PHP: `.git/HEAD` → `Composer\InstalledVersions` → aynı env değişkenleri. |

## Event şeması

Gövde `{ service, instance_id, dropped, events[] }` biçimindedir; tam tanım `schema/ingest.schema.json` (`@sqaft/inspector-sdk/schema`). Her event `type`, `ts`, `request_id` ve `labels` taşır.

| `type` | Alanlar |
|---|---|
| `request` | `attempt`, `method`, `url`, `headers`, `proxy_url`, `body` |
| `response` | `attempt`, `status`, `headers`, `duration_ms` |
| `body` | `attempt`, `bytes`, `parse_ok`, `read_ms`, `body` |
| `retry` | `attempt`, `policy`, `stage`, `delay_ms`, `exhausted` |
| `error` | `attempt`, `phase`, `error{name,message,code,stack,details}` |
| `settled` | `method`, `url`, `attempts`, `outcome`, `duration_ms`, `error` |
