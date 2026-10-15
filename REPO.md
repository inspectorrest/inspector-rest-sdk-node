# @inspector-rest/sdk

**Durum:** Geliştirme aşamasında  
**Tür:** Bağımsız kütüphane / ürün

HTTP client'lardan inspector.rest'e (`inspector-rest-api`) event gönderen SDK. Node (`@inspector-rest/sdk`: çekirdek, axios ve `@sqaft/reverse-client` adapter'ları) ve PHP (`inspector-rest/sdk`: Guzzle middleware) aynı repoda durur. Ayrıntılar: `README.md`.

## Komutlar

- `npm test` — `node --test 'test/**/*.test.js'`
- `composer install && composer test` — PHP testleri (`php/tests`)

## Bağlantılar

- `server_key`, `inspector-rest-console`'da bir ortam için üretilen ingest key'idir (`irk_…`); SDK `x-inspector-key` header'ı olarak gönderir, `inspector-rest-api` key'i registry üzerinden ortama çözer ve event'leri o ortamın DB'sine yazar. Key formatı veya header adı değişirse üç repoyu birlikte güncelle.
- `server_url` varsayılanı `https://api.inspector.rest`'dir (Node `src/create_transport.js`, PHP `Transport::DEFAULT_SERVER_URL`); `inspector-rest-api`'nin adresi değişirse ikisini ve `README.md`'yi güncelle. `server_key` yoksa gönderim kapalıdır (no-op + tek uyarı).
- Wire formatının tek kaynağı `schema/ingest.schema.json`'dır. `inspector-rest-api` ingest gövdesini bu şemayla doğrular; event alanları değişirse şemayı, `inspector-rest-api`'nin `src/db/insert_events.js` dosyasını ve `README.md`'deki event tablosunu birlikte güncelle.
- Node ve PHP tarafı aynı config anahtarlarını ve label birleştirme sırasını paylaşır; birinde değişirse diğerini de güncelle.
- Otomatik label'lar (`server_host`, `app_package`, `app_commit`) `inspector-rest-app`'in `src/lib/autoLabels.js` dosyasındaki `AUTO_LABEL_KEYS` ile eşleşir.

## inspector-rest Paketleri Hakkında

- `inspector-rest-*` paketleri npm registry'sinde yayınlanmaz; tüketiciler git bağımlılığı olarak kurar. Bu yüzden dışa açık API'deki her değişiklik tüketicileri doğrudan etkiler.
- Tüketicileri görmek için `updeps graph`.
