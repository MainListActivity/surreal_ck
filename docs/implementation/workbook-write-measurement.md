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

## Independent short-pair calibration, 2026-12-28 UTC

Test tree `44c9f32679c2f5e19d49ba8eaa43539ffc27139e`. Same verified engine, store, flags, warmup, 118 schema in both arms, and all fixture/workload/sample counts. 02:15:42.195–02:49:52.669 UTC; one pass/zero fail, 50 assertions; every measured request succeeded with no recognized conflicts, both activity increments verified, each isolated store closed normally and ports were available.

| Table / actor | Workload | Left P50 / P95 ms | Right P50 / P95 ms | Pooled delta | Round delta range | Empirical 95% interval | Interval within ±5% |
|---|---|---:|---:|---:|---:|---:|---:|
| Legacy / owner | Single | 237.537 / 403.000 | 237.289 / 423.502 | -0.104% | -3.796% to +8.504% | -2.685% to +2.620% | Yes |
| Legacy / owner | 20 rows | 278.993 / 382.935 | 280.163 / 407.083 | +0.419% | -3.758% to +9.524% | -1.854% to +3.253% | Yes |
| Legacy / member | Single | 208.476 / 341.395 | 212.064 / 362.449 | +1.721% | -7.287% to +9.046% | -1.565% to +6.597% | No |
| Legacy / member | 20 rows | 257.271 / 361.205 | 255.438 / 377.954 | -0.713% | -9.664% to +7.480% | -6.182% to +1.964% | No |
| Modern / owner | Single | 227.411 / 351.214 | 228.900 / 356.104 | +0.655% | -3.698% to +11.849% | -1.476% to +3.103% | Yes |
| Modern / owner | 20 rows | 287.858 / 417.583 | 292.863 / 439.739 | +1.739% | -7.444% to +14.579% | -1.748% to +8.917% | No |
| Modern / member | Single | 272.263 / 420.041 | 282.841 / 434.548 | +3.885% | -5.173% to +9.052% | +1.701% to +6.748% | No |
| Modern / member | 20 rows | 331.815 / 493.654 | 346.652 / 498.069 | +4.472% | -3.804% to +21.677% | -0.103% to +12.787% | No |

Legacy concurrency P50/P95: 267.367/347.095 → 265.994/393.187 ms. Modern: 336.640/527.890 → 315.164/421.967 ms. Both pairs had 640/640 successes per arm, zero failures and conflicts. Session issue-time skew was zero in each measured phase. Separate original-lifetime ordinary read witnesses succeeded at the start; near the end (age 1753.689s, nominal 46.311s remaining), both returned an unexpected row count rather than a typed expiration error. This observation is not classified as a proven expiration. Initial calibration's independent, later, structured expiration evidence remains valid. No measured session showed that error or unexpected result.

**Decision:** the short-pair design reduces observable same-version variation but five of eight empirical intervals still extend outside [-5%, +5%]. One excludes zero. The end-to-end test is not a qualified primary decision metric; neither calibration supersedes the prior version-comparison failure. No third calibration, no increased sample count to chase a result, and no subtraction of identical-version results from version-comparison results. Per the revised decision rule a qualified primary comparison passes only when its entire interval is below the 10% single / 15% 20-row limit, fails when its interval is entirely above the limit, otherwise is inconclusive.

Candidate measurement contract for review: the SDK supports actual per-statement server duration via query response statistics. Verify what boundaries the isolated matched engine really reports for an ordinary single write and complete 20-row transaction; clearly separate statement duration and any commit duration, and require a complete transaction measurement for the 20-row claim. If server stats omit part of the boundary, report that limitation instead of substituting an UPDATE-only metric. SDK scan/receive counters of -1 are unknown, not measured zero. A physical read/write-count metric must use verified, attributable actual storage metrics, not static statement counts or unavailable fields. Keep end-to-end timing as a separate reference, identical data and normal workload, and all failure/concurrency checks. Do not switch the primary criterion until the metric's semantics and measurement plan have been approved.

## Matched-engine internal metric availability, 2026-12-28 UTC

The exact aa0353d1438c source records the complete query-batch duration in surrealdb/core/src/dbs/executor.rs (2135–2178, 5623–5628, 5895). The normal bare write waits for its commit before completing (4105–4157, 5829–5877). Explicit transaction COMMIT waits for the actual transaction completion (4321–4338, 4919–4950), but the BEGIN response slot itself has a zero duration (5747–5755); an UPDATE-only or UPDATE-plus-COMMIT response statistic is consequently not a complete internal batch measurement. The observer's full batch duration is recorded to the Prometheus histogram surrealdb_query_duration_seconds with workspace and outcome dimensions (surrealdb/server/src/observe/metrics.rs 578–587, 678–686, 1302–1315). Query event time is measured inside the engine statement stream, not client transport or the separate retrieval of metrics.

At 03:10:02–03:11:42 UTC a disposable exact-engine 118 fixture used only a legitimate owner and ordinary member, in the same normal table of 20 synthetic rows. Actual startup readback again matched the five flags and the single 8.5.6 store. This was a small availability probe, *not* a calibration or version-comparison sample.

| Ordinary operation | End-to-end ms | Complete query batch ms | SDK statement slots ms |
|---|---:|---:|---|
| Owner single | 168.145 | 164.238 | 164.195 |
| Owner 20-row transaction | 261.139 | 253.919 | BEGIN 0, UPDATE 235.758, COMMIT 17.026 |
| Member single | 190.161 | 183.204 | 183.181 |
| Member 20-row transaction | 218.192 | 215.065 | BEGIN 0, UPDATE 205.965, COMMIT 8.197 |

For each of the four operations, the two consecutive quiet snapshots of the matched workspace histogram had zero count and sum change; after the ordinary write the same workspace count and successful count both increased by exactly one. The total duration increment was positive and included the complete batch, as independently supported by the source. The final expected 20 synthetic values were read back; one pass, zero failures, 13 assertions. Server exit and isolated cleanup were normal. SDK scanned/received counters were -1 throughout (unavailable, not measured zero).

**Candidate primary metric:** internal full-query-batch duration, not an UPDATE-only duration, and not end-to-end latency. Qualification requires a new *internal-metric* 118/118 measurement with a fixed sample plan and every paired-round 95% interval wholly within ±5%; the two previous end-to-end calibration records are retained and no additional end-to-end-only calibration is authorized. A metric increment is attributable only when exactly one query from the measured disposable workspace completed successfully, no other measured workspace had a change, and the cumulative duration increased. A quiet interval must produce zero increment. Locally authenticated fixture metric collection is outside client and server timing; unavailable/wrong-count measurement invalidates the sample, it is never guessed. Record end-to-end durations separately and retain all write outcomes.

If qualified, use the same matched internal measurement and fixed samples for three serially interleaved arms: two identical schema-118 controls and the optimized 119 candidate. Report the simultaneous control interval and both candidate comparisons. Predeclare the complete round/block balance and sample count before running. The entire interval must be below the 10% single / 15% 20-row thresholds to pass, entirely above to fail, otherwise inconclusive; a control that does not meet the precision requirement also cannot qualify a candidate. Do not subtract an identical-version result. If full internal timing cannot be qualified, use a verifiably attributable actual transaction read/write metric only if available (counts have no latency percentage gate); otherwise report the three-arm end-to-end result and its comparison against control variation for operator judgment, without opening a PR.
