Machine: Apple M1 Pro, 8 cores, 16 GB, Node v24.21.0, darwin/arm64; reps: 3

### main

| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| small_c50 | baseline | 10823 | - | 8.9 | - | 90.6 | - | - | 257 | - | - | - | - |
| small_c50 | sdk | 9826 | -9.2% | 8.8 | -0.1 | 100.1 | +10.5% | 0.48 | 318 | +61 | 0.00% | 0.00% | 0 / 0 / 0 |
| small_c50 | sdk_no_body | 9924 | -8.3% | 9.0 | +0.1 | 98.6 | +8.9% | 0.38 | 320 | +63 | 0.00% | 0.00% | 0 / 0 / 0 |
| small_c50 | sdk_trunc | 9836 | -9.1% | 8.8 | -0.1 | 99.7 | +10.1% | 0.46 | 316 | +59 | 0.00% | 0.00% | 0 / 0 / 0 |
| small_c200 | baseline | 9815 | - | 30.0 | - | 99.3 | - | - | 312 | - | - | - | - |
| small_c200 | sdk | 9152 | -6.8% | 34.3 | +4.3 | 107.1 | +7.9% | 0.82 | 380 | +69 | 0.00% | 0.00% | 0 / 0 / 0 |
| small_c200 | sdk_no_body | 9138 | -6.9% | 32.1 | +2.1 | 107.1 | +7.8% | 0.64 | 374 | +63 | 0.00% | 0.00% | 0 / 0 / 0 |
| medium_c50 | baseline | 2304 | - | 40.9 | - | 431.5 | - | - | 415 | - | - | - | - |
| medium_c50 | sdk | 2090 | -9.3% | 33.2 | -7.7 | 473.8 | +9.8% | 1.27 | 592 | +177 | 0.00% | 0.00% | 0 / 730 / 0 |
| medium_c50 | sdk_no_body | 2226 | -3.4% | 30.5 | -10.4 | 446.5 | +3.5% | 0.43 | 459 | +44 | 0.00% | 0.00% | 0 / 0 / 0 |
| medium_c50 | sdk_trunc | 2099 | -8.9% | 32.3 | -8.6 | 471.5 | +9.3% | 1.13 | 550 | +135 | 0.00% | 0.00% | 0 / 2000 / 0 |
| medium_c200 | baseline | 2287 | - | 94.8 | - | 432.8 | - | - | 430 | - | - | - | - |
| medium_c200 | sdk | 2130 | -6.9% | 108.7 | +13.8 | 464.7 | +7.4% | 1.93 | 637 | +208 | 0.00% | 0.00% | 0 / 7309 / 0 |
| medium_c200 | sdk_no_body | 2230 | -2.5% | 102.6 | +7.8 | 444.8 | +2.8% | 0.64 | 466 | +37 | 0.00% | 0.00% | 0 / 0 / 0 |
| large_c50 | baseline | 312 | - | 311.4 | - | 3190.2 | - | - | 456 | - | - | - | - |
| large_c50 | sdk | 299 | -3.9% | 180.9 | -130.5 | 3305.9 | +3.6% | 1.33 | 646 | +191 | 0.00% | 0.00% | 0 / 1376 / 0 |
| large_c50 | sdk_no_body | 307 | -1.5% | 169.4 | -142.0 | 3236.1 | +1.4% | 0.27 | 493 | +38 | 0.00% | 0.00% | 0 / 0 / 0 |
| large_c50 | sdk_trunc | 300 | -3.6% | 185.9 | -125.5 | 3280.0 | +2.8% | 1.39 | 623 | +167 | 0.00% | 0.00% | 0 / 1338 / 0 |
| large_c200 | baseline | 276 | - | 939.3 | - | 3383.7 | - | - | 904 | - | - | - | - |
| large_c200 | sdk | 283 | +2.5% | 1378.0 | +438.7 | 3474.9 | +2.7% | 1.64 | 1047 | +143 | 0.00% | 0.00% | 0 / 1739 / 0 |
| large_c200 | sdk_no_body | 293 | +6.0% | 1269.1 | +329.9 | 3391.2 | +0.2% | 0.82 | 961 | +57 | 0.00% | 0.00% | 0 / 0 / 0 |

### ceiling

| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| ceiling_small_d0 | baseline | 10596 | - | 65.8 | - | 92.7 | - | - | 380 | - | - | - | - |
| ceiling_small_d0 | sdk | 9651 | -8.9% | 72.3 | +6.5 | 101.8 | +9.8% | 1.71 | 434 | +55 | 0.00% | 0.00% | 0 / 0 / 0 |
| ceiling_small_d50 | sdk | 9574 | -9.6% | 84.5 | +18.7 | 102.1 | +10.1% | 1.67 | 436 | +56 | 0.00% | 0.00% | 0 / 0 / 0 |
| ceiling_small_d200 | sdk | 9612 | -9.3% | 72.3 | +6.4 | 102.2 | +10.2% | 1.66 | 455 | +75 | 0.00% | 0.00% | 0 / 0 / 0 |
| ceiling_medium_d200 | baseline | 2346 | - | 93.0 | - | 422.6 | - | - | 421 | - | - | - | - |
| ceiling_medium_d200 | sdk | 2223 | -5.2% | 106.7 | +13.7 | 444.7 | +5.2% | 1.80 | 593 | +172 | 0.00% | 0.00% | 0 / 16337 / 0 |

### post

| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| post100kb_small | baseline | 3960 | - | 23.8 | - | 250.9 | - | - | 435 | - | - | - | - |
| post100kb_small | sdk | 3393 | -14.3% | 21.7 | -2.1 | 290.6 | +15.8% | 1.37 | 541 | +105 | 0.00% | 0.00% | 0 / 2298 / 0 |
| post100kb_small | sdk_no_body | 3665 | -7.5% | 20.3 | -3.5 | 271.1 | +8.1% | 0.49 | 469 | +33 | 0.00% | 0.00% | 0 / 0 / 0 |

### error

| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| http500_small | baseline | 8339 | - | 11.4 | - | 118.3 | - | - | 259 | - | - | - | - |
| http500_small | sdk | 7628 | -8.5% | 11.8 | +0.4 | 129.2 | +9.2% | 0.66 | 334 | +75 | 0.00% | 0.00% | 0 / 0 / 0 |

### outage

| Scenario | Mode | req/s | Δ req/s | p99 ms | Δ p99 ms | main CPU µs/req | Δ main CPU | SDK max block ms | RSS peak MB | Δ RSS MB | loss (close) | loss (final) | dropped rec / text / bin |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| outage_medium | sdk | 2175 | - | 31.9 | - | 456.1 | - | 1.20 | 526 | - | 100.00% | 100.00% | 0 / 0 / 0 |
| outage_large | sdk | 308 | - | 166.9 | - | 3222.7 | - | 1.35 | 573 | - | 100.00% | 100.00% | 0 / 0 / 0 |

### ingest side (sdk modes)

| Scenario | Mode | batches | largest batch (records) | largest batch MB (wire) | wire bytes/request | total wire MB | close() ms |
|---|---|--:|--:|--:|--:|--:|--:|
| small_c50 | sdk | 64 | 508 | 0.02 | 42 | 1.3 | 11 |
| small_c50 | sdk_no_body | 26 | 1267 | 0.05 | 39 | 1.2 | 10 |
| small_c50 | sdk_trunc | 64 | 508 | 0.02 | 42 | 1.3 | 11 |
| small_c200 | sdk | 64 | 508 | 0.02 | 43 | 1.3 | 11 |
| small_c200 | sdk_no_body | 26 | 1265 | 0.05 | 40 | 1.2 | 9 |
| medium_c50 | sdk | 1255 | 508 | 0.02 | 875 | 10.0 | 57 |
| medium_c50 | sdk_no_body | 10 | 1260 | 0.05 | 41 | 0.5 | 10 |
| medium_c50 | sdk_trunc | 126 | 1150 | 0.05 | 65 | 0.7 | 18 |
| medium_c200 | sdk | 527 | 1150 | 0.05 | 389 | 4.5 | 43 |
| medium_c200 | sdk_no_body | 10 | 1261 | 0.05 | 41 | 0.5 | 15 |
| large_c50 | sdk | 427 | 332 | 0.06 | 13576 | 23.3 | 30 |
| large_c50 | sdk_no_body | 7 | 350 | 0.01 | 45 | 0.1 | 4 |
| large_c50 | sdk_trunc | 31 | 298 | 0.01 | 71 | 0.1 | 28 |
| large_c200 | sdk | 64 | 902 | 0.06 | 1993 | 3.4 | 67 |
| large_c200 | sdk_no_body | 6 | 401 | 0.02 | 44 | 0.1 | 7 |
| ceiling_small_d0 | sdk | 123 | 509 | 0.02 | 42 | 2.5 | 15 |
| ceiling_small_d50 | sdk | 123 | 508 | 0.02 | 42 | 2.5 | 68 |
| ceiling_small_d200 | sdk | 123 | 509 | 0.02 | 42 | 2.5 | 434 |
| ceiling_medium_d200 | sdk | 91 | 1151 | 0.05 | 78 | 1.3 | 1091 |
| post100kb_small | sdk | 653 | 659 | 0.03 | 336 | 3.1 | 73 |
| post100kb_small | sdk_no_body | 9 | 1179 | 0.05 | 41 | 0.4 | 10 |
| http500_small | sdk | 70 | 318 | 0.02 | 49 | 1.0 | 12 |
| outage_medium | sdk | 0 | 0 | 0.00 | 0 | 0.0 | 58 |
| outage_large | sdk | 0 | 0 | 0.00 | 0 | 0.0 | 41 |
