# Learnings

## 2026-10-06 — Guzzle'da `push` middleware'i yığının en içine koyar
`HandlerStack::push` middleware'i handler'a en yakın (en içte), `unshift` ise en dışta çalıştırır. `http_errors` dışarıda kaldığı için `push` ile eklenen middleware 4xx/5xx yanıtlarını rejection olarak değil, normal yanıt olarak görür. `GuzzleMiddleware` iki durumu da hata olarak bildirir.

## 2026-10-06 — Axios'ta ham gövde `transformResponse` içinde yakalanır
Axios, response interceptor'a ulaştığında gövdeyi çoktan parse etmiştir. Ham metin, `transformResponse` dizisinin başına eklenen bir fonksiyonla (içinde `this` isteğin config'idir) yakalanır. Özel config alanları (`inspector_*`) response config'inde korunur.
