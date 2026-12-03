# @inspector-rest/sdk

**Durum:** Yayında
**Tür:** Bağımsız kütüphane / ürün
**Yayın:** npm (`@inspector-rest/sdk`)

inspector.rest için Node SDK'sı (npm paketi `@inspector-rest/sdk`, TypeScript strict, çalışma zamanı bağımlılığı yok, `engines.node >=22`). HTTP client'ların isteklerini kaydeder: axios adapter'ı (`@inspector-rest/sdk/axios`), `@sqaft-reverse/client` observer'ı (`@inspector-rest/sdk/reverse-client`) ve herhangi bir client için yaşam döngüsü olayları (`on_request`, `on_response`, `on_body`, `on_retry`, `on_error`, `on_settled`). Ingest wire şeması bu repodadır (`schema/ingest.schema.json`, `@inspector-rest/sdk/schema`). PHP SDK'sı ayrı repodadır (`inspector-rest-sdk-php`). Müşteriye yönelik doküman: `README.md` (İngilizce).

Bu repoda kod yorumları İngilizcedir (workspace dil kuralının istisnası); repo dokümanları (`CLAUDE.md`, `LEARNINGS.md`) Türkçedir.

## Komutlar

- `npm test`: Vitest. `test/support/global_setup.ts` önce `dist/`'i derler (worker thread testleri derlenmiş `dist/src/worker.js`'i çalıştırır). Testler gerçek `node:http` sunucularına karşı çalışır: `FakeIngest` (ingest taklidi: zstd/gzip açar, multipart ayrıştırır, yanıtları betiklenir), `Target` (axios'un konuştuğu sunucu).
- `npm run typecheck`, `npm run lint`, `npm run build` (`dist/`, CommonJS; `prepare` da derler).
- `npm run bench`: azaltılmış benchmark + kapı (`bench/check.js`); GitHub Actions'ta aynı küme `Benchmark` iş akışıyla elle tetiklenir (`.github/workflows/test.yml` ve `bench.yml` yalnızca `workflow_dispatch`). `npm run bench:full`: bütün senaryolar, çıktı `bench/results/full.md`. `npm run bench:micro`: ağsız istek başı maliyet.

## Yapı

- Sıcak yol: `src/inspector.ts` (olaylar ve `FAST` yolu), `src/rec.ts` (istek başına kayıt; yalnızca referans tutar), `src/adapters/axios.ts`. Sıcak yolda kopyalama, `JSON.stringify` ve encode yoktur.
- Pipeline (`src/pipeline.ts` arayüzü): `src/worker_pipeline.ts` (ana thread: kısa bir bekleme süresinden sonra biten kayıtları worker'a structured clone ile kopyalar; kopyalama `copy_slice` ile en çok yarım ms'lik dilimlerle ve sınırlı boyutlu mesajlarla yapılır, timer'la başlayan drain dilimler arasında event loop'a döner; loop turları uzun süren doygun bir uygulamada hazır kayıtlar timer'ı beklemez, biten bir isteğin `enqueue`'u callback'in hemen ardından (microtask) küçük bir dilim çalıştırır; `src/transfer.ts` klonlanamayan değerleri çevirir) ve `src/worker.ts` (worker: `Transport`'u çalıştırır). `stats().max_block_ms` dilimlerin duvar saati süresidir (benchmark kapısı bunu kullanır); `max_block_cpu_ms` aynı dilimlerin thread CPU süresidir (`src/run_clock.ts`; `process.threadCpuUsage` yoksa duvar saati). Worker açılamazsa, ya da `redact_hook` / `error_details` / özel `fetch` varsa ya da Node değilse `src/transport.ts` ana thread'de çalışır.
- `src/transport.ts`: kuyruk (`src/queue.ts`, bayt sınırlı), batch kurma (`src/batch.ts`, dilimli serileştirme), sıkıştırma (`src/compress.ts`), gönderim, 413 / 415 / 429 `quota_exceeded` / 403 `organization_suspended` / 503 / 401 davranışı, devre kesici, yük bütçesi (`src/load.ts`).
- Serileştirme: `src/serialize.ts` (kayıt → JSON; büyük gövde metinleri dilimli kaçışlanır), `src/bodies.ts` (gövde sınıflandırma: metin / binary / stream).
- Wire şeması: `schema/ingest.schema.json` tek kaynaktır (`$id`: `https://docs.inspector.rest/schemas/ingest.schema.json`; docs sitesi dosyayı bu adreste sunar); `src/schema.ts` aynı şemayı, TS tiplerini ve protokol sabitlerini dışa açar ve başka hiçbir SDK koduna bağlanmaz. `schema/fixtures/` örnek batch'lerdir (PHP SDK ve api bunlarla sınar).
- `src/runtime_identity.ts`: `server_host`, `app_package`, `app_commit` label'ları (asenkron, açılışta bir kez).

## Bağlantılar

- Ingest key biçimi `irk_<org-slug>_<secret>`; SDK adresi `https://<org-slug>.api.inspector.rest` olarak key'den türetir, `server_url` yalnızca yerel geliştirme içindir. Header adı `x-inspector-key`, uç `POST /api/ingest`. Key biçimi, header adı ya da uç yolu değişirse `inspector-rest-api` ve `inspector-rest-sdk-php` birlikte güncellenir.
- Wire şeması değişirse (alanlar, `dropped` sayaçları, multipart düzeni): `schema/ingest.schema.json`, `src/schema.ts`, `schema/fixtures/`, `README.md` ("Wire format"), sonra `inspector-rest-sdk-php`, `inspector-rest-api` (`@inspector-rest/sdk/schema` ile doğrular) ve `inspector-rest-docs` (wire referansını buradan üretir).
- Node ve PHP SDK'ları aynı config adlarını, label birleştirme sırasını ve kayıt biçimini paylaşır; birinde değişirse diğerini de güncelle.
- Otomatik label'lar (`server_host`, `app_package`, `app_commit`) `inspector-rest-app`'teki otomatik label anahtarlarıyla eşleşir.
- Ingest sözleşmesi (api tarafı): kayıt başına doğrulama ve `{ accepted, rejected[] }`, `413` → SDK böler, `429 quota_exceeded` ve `403 organization_suspended` → SDK yakalamayı durdurur ve `Retry-After` sonrası boş batch ile dener, `503 + Retry-After` → SDK bekler, `401` → SDK kapanır. SDK `zstd` (yoksa `gzip`) `content-encoding`'i ve büyük batch'lerde birleştirilmiş birden çok frame / member gönderir; api bunları tek akış olarak açabilmelidir.
- Benchmark hedefleri `bench/thresholds.json`'dadır: SDK'nın aynı senaryonun SDK'sız koşusuna göre ekleyebileceği yük. Küçük gövdede istek/sn kaybı ≤ %12 ve p99 artışı ≤ 5 ms; her senaryoda SDK kaynaklı event loop bloğu ≤ 2 ms, istek/sn kaybı ≤ %20, bellek artışı ≤ 256 MB; ingest erişilebilirken `close()`'da kayıp kayıt 0. Dosya hedefleri (`spec`) ve kapının zorladığı sınırları (`limit`) ayrı tutar; `node bench/check.js <ad> --strict` hedefleri uygular.
- Tüketicileri görmek için `updeps graph`.

## Yayın

- Paket npm'de yayındadır; sürümler semver'e göre artırılır, her sürüm `CHANGELOG.md`'ye yazılır. Kırıcı değişiklik yeni bir major sürümle çıkar.
- Yayın `.github/workflows/publish.yml` ile yapılır (yalnızca elle: `gh workflow run publish.yml --ref main`): `package.json`'daki sürüm npm'de yoksa test + build + `npm publish`, ardından `v<sürüm>` tag'i ve GitHub Release. Kimlik doğrulama npm trusted publishing'dir (OIDC; token secret'ı yok); güvenilen yayıncı npm'de bu repo ve `publish.yml` ile tanımlıdır (GitHub Actions, "Allow npm publish"). Bağlantı eksikse ya da süresi dolduysa paketin npmjs.com Settings → Trusted Publisher bölümünde aynı değerlerle yeniden oluşturulur (workspace'in `/deploy` skill'i, "Paket yayını").
- Akış: `version` artırılır, `CHANGELOG.md`'ye girdi eklenir, commit + push, iş akışı çalıştırılır, `npm view <paket> version` ile doğrulanır. Projenin `/deploy` skill'i bunu yapar.
