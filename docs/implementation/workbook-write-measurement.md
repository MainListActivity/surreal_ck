# Ordinary workbook write measurement

This is an opt-in isolated measurement, not a standard CI timeout or a production latency claim. All data, identities, and stores are disposable fixtures. No external account or workload is involved.

## Initial same-version calibration, 2026-12-28 UTC

Test tree: `74f06258fa2e487e5b113a85590844c673681662`. Both arms schema 118, SurrealDB `aa0353d1438c4fc5c6d10b70e4a7282c26657618` Linux amd64, PD/TiKV 8.5.6, one Up store, storage format 32772 clean. Runtime fixture flags: quota drain true, async commit false, mutation limit 16777216, gRPC encoding 16777216/decoding 167772160. Both arms: 20 workbooks, 200 sheets, 1246 seeded rows. Four table/actor combinations, eight rounds each: 80 one-row requests and ten 20-row transactions per arm/round. Order factors (arm first and workload first) were independently balanced, each of four cells twice. No retry. Each table's four-editor workload is 640 operations/arm on distinct ordinary rows.

35 minutes (01:34:27.871–02:09:29.635 UTC); one pass/zero fail, 50 assertions, all expected successful rows and both independent activity increments confirmed. Every arm had zero failed writes and zero identified conflicts. Fork exited normally; all four isolated ports were confirmed available.

Two ordinary 30-minute local session witnesses read their own fixture successfully near age 1.3s. After their natural lifetime, both returned the structured category `session-expired` (age 1884.445s, 84.445s past expiry). The actual measurement sessions were renewed together outside each measured phase, issued at the same second in both arms. The earlier initial comparison did not record the exact failure category; this witness demonstrates the finite ordinary session lifetime, without retroactively assigning a category to unlogged errors.

| Table / actor | Workload | Left P50 / P95 ms | Right P50 / P95 ms | Pooled delta | Round delta range | Empirical 95% interval | Projected minimum rounds |
|---|---|---:|---:|---:|---:|---:|---:|
| Legacy / owner | Single | 250.151 / 470.346 | 254.453 / 483.415 | +1.720% | -14.948% to +40.393% | -5.167% to +12.433% | 40 |
| Legacy / owner | 20 rows | 338.935 / 591.477 | 307.267 / 522.096 | -9.343% | -25.859% to +5.225% | -19.427% to -0.077% | 16 |
| Legacy / member | Single | 277.126 / 464.769 | 296.210 / 485.473 | +6.887% | -8.440% to +17.023% | +2.007% to +9.982% | 8 |
| Legacy / member | 20 rows | 319.537 / 458.646 | 333.521 / 420.334 | +4.376% | -18.233% to +16.152% | +2.073% to +7.281% | 8 |
| Modern / owner | Single | 245.440 / 346.192 | 240.865 / 337.056 | -1.864% | -7.221% to +5.218% | -3.808% to +0.576% | 8 |
| Modern / owner | 20 rows | 304.876 / 382.395 | 306.820 / 428.718 | +0.638% | -13.205% to +44.936% | -1.224% to +6.396% | 8 |
| Modern / member | Single | 246.732 / 344.336 | 250.942 / 386.250 | +1.706% | -6.591% to +19.738% | -2.577% to +5.620% | 8 |
| Modern / member | 20 rows | 312.552 / 418.136 | 319.083 / 532.887 | +2.090% | -16.609% to +19.914% | -1.549% to +5.902% | 8 |

Legacy concurrency P50/P95: 366.796/588.594 → 338.210/499.561 ms. Modern: 296.593/453.553 → 297.020/362.536 ms. Both pairs had 640/640 successful operations per arm, zero conflicts.

The pooled statistic uses all individual request durations, not an average of round medians. At eight rounds, each factorial cell has two paired rounds; enumerate all 4^4 equally weighted combinations of resampling those two paired rounds within each cell. The interval is empirical percentiles 2.5 and 97.5. For a target halfwidth of 5 percentage points (single) or 7.5 (20-row), the conservative halfwidth is the farther endpoint from the pooled estimate. Project 8 × (halfwidth / target)^2 rounds, rounded upward to a multiple of four, at least eight. This is a planning estimate, not a confidence guarantee; it cannot repair an arm bias.

The same-version results suggest substantial variation and three empirical intervals that exclude zero. Simply increasing the largest group to 40 rounds is not an adequate answer to possible systematic timing drift. The prior 118/119 comparison remains failed: the two valid over-budget groups were legacy ordinary-member 20-row transactions (+16.419%) and modern owner single writes (+15.124%). Its modern member and concurrent baseline became invalid late in the run; those groups were not accepted. The initial two overall 15-minute experiment timeouts and the later completed failure remain separate records. These identical-version numbers do not supersede them.

## Independent second calibration (predeclared)

Use exactly the same eight rounds, inputs, warmup, order-factor balance, and concurrent-editor workload. Change only the temporal pairing: inside each full round, a one-row workload is executed in serial two-arm pairs of ten ordinary requests; a batch workload in serial two-arm pairs of one ordinary 20-row transaction. Alternate the first arm across the eight or ten blocks. Both arms perform identical requests in identical per-arm order. No two arms run concurrently. Log original request durations outside each timed operation. Keep all failures and require a valid nonempty baseline; never pass an all-failed or incomplete comparison. Renew the normal disposable sessions together before each whole measured role/table or concurrency phase, outside latency measurement.

Repeat this independent 118/118 calibration once, retaining the first calibration. Apply the same interval and sample projection to full paired rounds, not individual requests as supposedly independent replicates. Future 118/119 comparison must share the short-block lengths, factorial schedule, warmup and ordinary workload; only the predeclared number of full rounds may differ. If residual systematic bias or resource/sample requirements still make the precision target unreasonable, report it rather than selecting another result. Do not begin version-comparison timing until the sample plan is fixed in advance; if the resulting measured uncertainty still cannot distinguish the budget, report it as inconclusive. Never subtract the 118/118 result from the 118/119 result. The version-comparison median limits remain 10% for single and 15% for 20-row batches, with no increase in concurrent failures or conflicts. Neither an absent baseline nor a non-conflict error can pass.

The experiment is invoked with the existing isolated TiKV harness and `RUN_LOCAL_WORKBOOK_ENTITY_TIKV=1 RUN_LOCAL_WORKBOOK_ENTITY_COST=1 LOCAL_WORKBOOK_ENTITY_COST_MODE=calibration`. It is not a live-workspace command. The standalone analysis command consumes the local log: `python3 scripts/qa/workbook-write-calibration.py <calibration-log>`.
