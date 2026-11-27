# Learnings

## 2026-10-15 — Spread ile birleştirilen varsayılanları `undefined` ezer
`{ ...DEFAULTS, ...options }` içinde `options.server_url` açıkça `undefined` ise (ör. tanımsız bir env değişkeni) varsayılan da `undefined` olur. Config bu yüzden tek tek çözülür (`resolve_config`), `server_url` için `config.server_url || undefined` kullanılır.

## 2026-10-29 — Bir istekte SDK maliyeti: serileştirme ana thread'de kalırsa hedef tutmaz
Axios istemcisinde (istek başına ~90 µs) sıcak yol ~3 µs, aynı thread'de JSON serileştirme + `Buffer` dönüşümü ~6 µs tutar; serileştirme ana thread'de kalınca küçük gövdede istek/sn kaybı ~%28 olur. Serileştirme, sıkıştırma ve gönderim worker thread'de yapılınca (ana thread yalnızca biten kaydı structured clone ile kopyalar, ~1,5 µs) kayıp ~%9'a iner ve `bench/thresholds.json`'daki %12 hedefinin altında kalır.

## 2026-10-29 — `instance.getUri(config)` maliyetin yarısıydı
`getUri` config'i baştan `mergeConfig` ile birleştirir (~14 µs). URL adapter içinde `baseURL + url` ve düz parametre serileştirmesiyle kurulur; yalnızca iç içe parametre ya da özel `paramsSerializer` varsa axios'a düşülür.

## 2026-10-29 — `AxiosHeaders` için `toJSON()` yerine kendi alanları okunur
`AxiosHeaders` header'ları kendi enumerable alanları olarak tutar; `toJSON()` her çağrıda `forEach` ile yeni nesne üretir ve serileştirmede toplam maliyetin büyük kısmıydı. `Object.entries` aynı sonucu birkaç kat hızlı verir.

## 2026-10-29 — Aynı sürecte iki axios kopyası adapter çözümlemesini yavaşlatır
`axios.create()` örneğinde adapter adlarını (`['xhr','http','fetch']`) çözmek için paketteki `getAdapter` gerekir. Başka bir axios kopyasından gelen adapter, `AxiosHeaders.from` içinde `instanceof` tutmadığı için her istekte başlıkları yeniden kurar. Tek kopya kullanılmalı; çözülen adapter instance başına önbelleğe alınır (`config.env` ile özel fetch verilmediyse).

## 2026-10-29 — `worker.unref()` 'message' dinleyicisinden sonra çağrılmalı
`Worker` nesnesine sonradan eklenen `'message'` dinleyicisi port'u yeniden referanslar ve süreç kendiliğinden çıkmaz. `unref()` dinleyicilerden sonra çağrılır; flush sırasında geçici `ref()` yapılır.

## 2026-10-29 — Worker'ın genç nesil boyutu RSS'i belirliyor
Büyük gövdeler kısa ömürlü büyük string'lerdir; worker'ın varsayılan genç nesil alanı bunları RSS'e çevirdi (100 KB gövdede ~+250 MB). `resourceLimits.maxYoungGenerationSizeMb: 8` ile artış kuyruk sınırı + yaklaşık 100 MB'a indi.

## 2026-10-29 — Yük bütçesi tek pencerelik tepeleri saymamalı
Soğuk başlangıçtaki JIT'li ilk `postMessage` çağrıları bir pencerede CPU payını şişirip gövde düşürmeye yol açıyordu. Bir seviye, eşiğin üstünde ardışık iki pencere sürerse devreye girer. Kuyruk dolulukları gövde düşürür ama kaydı düşürmez; kayıt düşürme kuyruğun kendi en-eski-önce kuralıdır.

## 2026-10-29 — Yapısal klonlama Error, `Headers`, `URLSearchParams` ve akışları taşımaz
Worker'a giden kayıtta hata nesneleri (özel alanlar kaybolur), `Headers`, `URLSearchParams`, `Blob`/`FormData` ve retry politikalarındaki fonksiyonlar `DataCloneError` ya da veri kaybı yaratır. Bunlar kopyalamadan önce çevrilir (`src/transfer.ts`); hata nesneleri ana thread'de serileştirilir, bu yüzden `error_details` ve `redact_hook` ana thread'de çalışır.

## 2026-10-29 — Gövdeyi kırpınca `size` özgün boyutu göstermeli
`max_body_bytes` ile kırpılan metnin `size` alanı kırpılmış metinden hesaplandığında özgün boyut kayboluyordu; boyut kırpmadan önce ölçülür.

## 2026-10-29 — Benchmark eşzamanlı işten çok etkilenir
Benchmark sırasında aynı makinede kısa bir build çalışınca küçük gövdedeki istek/sn kaybı %8'den %13'e çıktı. Eşiklere karşı karar verilecek ölçümler makinede başka iş yokken alınır; sınıra yakın bir sonuç (ör. event loop bloğu 2 ms civarı) tek koşuyla değerlendirilmez.

## 2026-10-29 — Kopyalama dilimi: bütçe mesajlar arasında denetlenir, doygun loop'ta turda tek dilim yetmez
Dilim bütçesi yalnızca mesajlar arasında denetlendiği için bir dilim bütçe artı bir mesaj kadar sürer ve bir `postMessage`'ın ~25 µs'lik sabit maliyeti yüzünden mesajı küçültmek de tek başına yetmez; dilim bütçesi ve mesaj boyutu tahmini maliyete göre ayarlanmalıdır (`copy_slice`). 500 eşzamanlı bağlantıda loop turu ~50 ms sürer ve timer turda bir kez çalışır, turda tek dilim talebe yetişmez; bu yüzden kayıtlar uzun beklediyse bir sonraki `enqueue` callback'in hemen ardından küçük bir dilim çalıştırır.

## 2026-10-29 — Dilim süresi duvar saatiyle ölçülünce işletim sisteminin kesintileri de içine girer
Yoğun bir makinede (Spotlight, WindowServer; load average 20) SDK olmadan yalnızca `performance.now()` okuyan boş bir döngü bile saniyede onlarca kez 1 ms'den uzun (en çok 17–50 ms) kesintiye uğruyor. Aynı koşuda SDK dilimlerinin duvar süresi 1,7–12 ms'ye çıkarken CPU süreleri 0,2–0,8 ms'de kalıyordu. Uygulamanın event loop'u bu süre boyunca yine bekler, bu yüzden kapı duvar saatiyle kalır; `max_block_cpu_ms` (`process.threadCpuUsage`, çağrı başına ~1 µs) aynı dilimlerin CPU süresini ayrıca verir ve kesinti ile SDK işini ayırt etmeye yarar.

## 2026-10-29 — Mesajlar küçülünce her mesaj sonrası durum göndermek ana thread'e yük olur
Worker her kayıt mesajından sonra durumu (sayaçlarla birlikte) ana thread'e gönderiyordu; 32 kayıtlık mesajlarla orta gövdeli senaryoda 10 sn'de yaklaşık 3000 durum mesajı ana thread'de ayrıştırıldı. Kayıt mesajından sonra durum yalnızca `status` / shed seviyesi / `busy` değişince hemen gider, sayaçlar 100 ms'lik aralıkla akar; aynı senaryoda ~100 mesaj kalır.
