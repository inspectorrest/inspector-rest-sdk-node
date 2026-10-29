# Learnings

## 2026-10-29 — Bir istekte SDK maliyeti: serileştirme ana thread'de kalırsa hedef tutmaz
Axios istemcisinde (istek başına ~90 µs) sıcak yol yaklaşık 3 µs, aynı thread'de JSON serileştirme + `Buffer` dönüşümü yaklaşık 6 µs, gönderim ve GC birkaç µs ekliyor. Serileştirme, sıkıştırma ve gönderimi worker thread'e almak (ana thread yalnızca biten kaydı structured clone ile kopyalar, ~1,5 µs) istek/sn kaybını ~%28'den ~%9'a indirdi. SPEC'in %3 hedefi bu benchmark'ta (istek başına çok küçük iş) yalnızca bir adapter + kayıt nesnesi tahsisiyle bile aşılıyor.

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

## 2026-10-15 — Spread ile birleştirilen varsayılanları `undefined` ezer
`{ ...DEFAULTS, ...options }` içinde `options.server_url` açıkça `undefined` ise (ör. tanımsız bir env değişkeni) varsayılan da `undefined` olur. Config bu yüzden tek tek çözülür (`resolve_config`), `server_url` için `config.server_url || undefined` kullanılır.

## 2026-10-29 — Benchmark eşzamanlı işten çok etkilenir
Benchmark sırasında aynı makinede kısa bir build çalışınca küçük gövdedeki istek/sn kaybı %8'den %13'e çıktı. Eşiklere karşı karar verilecek ölçümler makinede başka iş yokken alınır; sınıra yakın bir sonuç (ör. event loop bloğu 2 ms civarı) tek koşuyla değerlendirilmez.
