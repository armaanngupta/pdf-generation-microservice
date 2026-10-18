# Phase 5: Load Tests and Break-It Experiments

Every number here comes from `bench/results/load-*.jsonl` via `node bench/load/report.mjs`, which
generates [`load-tables.md`](load-tables.md) (all tables, every run). Commands: `bench/load.sh`,
`bench/load2.sh`, `bench/containment.sh`, `bench/containment-latency.sh`.

## 1. What was run

| Item | Value |
|---|---|
| Topology | The service as it runs in production: **the API and the worker as two separate Node processes, plus Chromium**, in ONE Docker container with a CPU limit. Postgres is a separate container (RDS stand-in); storage is local disk (S3 stand-in). The load generator is a third process **inside the same container**, standing in for Django (which would also use this box's CPU) |
| Documents | Unique 25-row invoices (no cache hits), so every request is a real render |
| CPU | `--cpus=2` and `--cpus=1` (CFS quota), or two pinned CPUs (`--cpuset-cpus=0,1`) with Docker CPU shares 205 vs 1024 for the contention runs, the same 1:5 ratio as `CPUWeight=20` vs 100 |
| Hardware | The same dev laptop as Phase 1 (hybrid-core i5-1235U under Docker/WSL2), **not an r6i.large** |
| Arrivals | Open-loop Poisson (arrivals do not wait for completions) for the sweeps; a deterministic-plus-Poisson mix of 1,000 singles/min and 10 bulk requests/min × 100 documents for bursts |
| Latency | Client-observed: request sent → download URL obtained, polling like the real client library. Also server-side: `created_at → finished_at` from the database, independent of polling |

## 2. Threats to validity (read first)

1. **Dev-laptop CPU**, same caveat as `BENCHMARKS.md` §1: absolute figures are optimistic for an r6i.large.
2. **The machine slept mid-run once.** The Docker VM paused, Postgres' wall clock jumped ~50 minutes, and every database-timestamp metric of the first 60-second burst became nonsense (a p95 of 3,106 s in a 6-minute test). That file is kept as `load-burst60-cpus2-INVALID-machine-slept.jsonl`; the experiment was repeated and the harness now compares wall clock with monotonic clock and marks a run `INVALID`.
3. **My first sweep distorted its own overload results.** The load generator polled every 100 ms from ~100 outstanding requests *inside the same CPU quota*, which steals CPU from the service it is measuring (achieved ~115/min at 2 CPUs). The sweep was repeated with a 1 s poll (achieved up to 163/min). Treat the 100 ms rows as valid only below saturation.
4. **The generator shares the box.** That is realistic (Django would), but it means "capacity" here includes the cost of receiving requests.
5. **Single 25-row template, local-disk storage, small n.** Rows have 25–230 samples (45 s to ~2 min each); low-rate rows are the thinnest. `cpuset` pinning does not guarantee the two CPUs are not sibling hyperthreads of one core on this laptop.
6. **Laptop clock speed varied between runs**: the same CPU hog alone ran at 148M then 98M iterations/s, and the renderer alone at 381 then 272 PDFs/min. Ratios against an uncontended baseline inherit that noise; absolute contended numbers were stable (44/min twice).
7. In the "under hog" rows the `CPU` column is `n/a` (no CFS quota exists to divide by); earlier output of that column for those rows was a harness bug and is discarded.

## 3. Saturation sweeps: where does p95 cross 5 s?

Single documents, open-loop. "Direct" = answered with the download URL in the first response (no polling).

**2 CPUs (poll 1 s, the realistic client)**

| offered /min | direct | client p95 (s) | server p95 (s) | achieved /min | max queue |
|---|---|---|---|---|---|
| 120 | 73% | 5.42 | 4.50 | 136 | 11 |
| 180 | 45% | 6.39 | 5.52 | 163 | 16 |
| 240 | 12% | 42.75 | 41.74 | 122 | 93 |
| 300 | 7% | 70.81 | 69.82 | 118 | 152 |

First sweep (poll 100 ms; valid below saturation): 20/min p95 0.70 s, 60/min 0.86 s, 120/min 2.30 s (all answered directly).

**1 CPU**: 20/min p95 1.52 s; 40/min 1.09 s; **80/min 4.04 s (poll 100 ms) but 10.6 s (poll 1 s)**: right at the knee; 120/min 18–42 s; saturates at ~70–78/min.

**Under a CPU hog (renderer at 1/6 weight on the same two CPUs; poll 0.5 s)**

| offered /min | direct | client p50 (s) | client p95 (s) | server p95 (s) | achieved /min |
|---|---|---|---|---|---|
| 10 | 96% | 2.07 | 3.31 | 3.10 | 12 |
| 20 | 96% | 2.21 | 3.25 | 2.91 | 24 |
| 30 | 52% | 3.01 | 5.97 | 5.45 | 31 |
| 40 | 29% | 4.58 | 11.05 | 10.51 | 43 |

**Reading it:**
- With nothing competing, a single request is answered in ~0.3 s (p50) and **p95 stays under 5 s up to about 60/min at 2 CPUs and 40/min at 1 CPU**. Around 120/min (2 CPUs) and 80/min (1 CPU) it is at the knee, and beyond ~160/min (2 CPUs) the queue grows without bound.
- Whole-stack throughput tops out around **136–163/min at 2 CPUs and ~70–78/min at 1 CPU** for 25-row documents. Render-only capacity (Phase 1) was 280–490/min for the same documents: **the API, database, storage, Node processes and request handling cost roughly half the box.**
- With a CPU-saturating neighbour at the lowest CPU weight, the median single request takes ~2.1 s (six times slower) and **p95 is ~3.3 s at 10–20/min, so the 5 s target still holds at normal load (2.84/min is below the lowest rate measured; not itself measured) but not above ~30/min**.
- Below the knee almost every request is answered directly (no polling) in the first response; above it clients must poll, and latency grows with the backlog, not with the render time.

## 4. Burst and drain at the stated peak

1,000 singles/min + 10 bulk requests/min × 100 documents (25-row), 2 CPUs, default admission control.

| | 10 s burst | 60 s burst |
|---|---|---|
| Arrivals | 165 singles + 2 bulk (200 docs) | 1,000 singles + 10 bulk (1,000 docs) |
| Bulk accepted / shed (HTTP 429) | 2 / 0 | **3 / 7** (700 documents shed by admission control) |
| Singles rejected | 0 | 0 (hard cap of 5,000 never reached) |
| Time to **answer** a single request | p50 313 ms, p95 868 ms | p50 297 ms, p95 814 ms |
| Peak queue depth | 343 | 1,174 |
| Time to drain after the burst | **91 s** | **333 s** |
| Interactive latency (created → done) | p50 21 s, p95 36 s, max 38 s | p50 126 s, p95 220 s, max 233 s |
| Bulk document latency | p50 70 s, max 92 s | p50 336 s, max 379 s |
| Service rate during burst / during drain | 130 / 227 per min | 125 / 212 per min |

**Reading it:**
- **The 5 s target is not met during a burst, and cannot be on this hardware.** Single requests are always *answered* in ~0.3 s (a 202 with an ETA), but the document arrives only when its turn comes: tens of seconds to minutes. This is the honest limitation stated in `09`.
- **Priority works**: interactive requests overtake queued bulk (bulk waited ~3× longer); no interactive request was rejected.
- **Backpressure works**: bulk is shed first (7 of 10 requests in the long burst). The Django client must treat 429 as "retry later".
- **Receiving the burst costs about 40% of the service rate** (125–130/min while 1,000/min arrive, 212–227/min once they stop).
- Drain time is driven by the **drain-phase** rate: 333 s ≈ 1,175 jobs ÷ 212/min. Dividing by the burst-phase rate over-predicts the drain by ~1.7× (566 s predicted vs 333 s measured).
- Extrapolation, **ESTIMATE, not measured**: a 5-minute burst fills the 5,000-job hard cap; draining 5,000 at ~212/min is ≈ 24 minutes (the rest of the arrivals would be answered 429). `09` §B.4 had predicted 9.6 hours from the unmeasured service rate.

## 5. Containment: does a low CPU weight protect the neighbour?

The renderer container has 205 CPU shares and a CPU hog ("Django") has 1024, both pinned to the same two CPUs.

| | Run 1 | Run 2 |
|---|---|---|
| Renderer alone (closed loop, 40 outstanding) | 381 /min | 272 /min |
| Renderer with the hog | **44 /min** | **44 /min** |
| Renderer kept | 11.5% | 16.2% |
| Hog alone / with renderer (iterations/s) | 148.5M / 106.2M | 97.6M / 104.4M |
| Hog retained | 71.5% | 106.9% |

- **The renderer is throttled hard: 44 PDFs/min (both runs), against 272–381/min uncontended.** That is the measured replacement for the modelled "floor" in `09`, and is consistent with a 1:6 weight (11–16% kept).
- **Whether the neighbour is protected is inconclusive.** Its retained throughput came out 71% and 107% because the uncontended baseline moved with the laptop's clock speed; its throughput *with* the renderer present was stable (~105M). The weight-based design is expected to bound the renderer to ~1/6 of the CPUs, and the renderer's own numbers agree, but I did not obtain a clean measurement of ERP latency. **Measuring Django's real p95 under the renderer remains the open containment test** (needs a live Django on the target host).

## 6. Chaos: SIGKILL the worker mid-bulk

Real processes, real Chromium: a bulk of 60 documents; the worker is `SIGKILL`ed with 20–21 done and 2 rendering; a replacement worker starts.

- **Recovery**: every document completes (60/60), only the 2 in flight were retried, the bundle is published with all 60 PDFs, in **14.0–14.9 s** (an 8 s lease + the remaining work; repeated three times).
- **Orphaned Chromium (defect found and fixed)**: with the default websocket launch the killed worker left **2 orphaned browsers (~22 processes)**, and after the replacement started there were 4 browsers instead of 2 (42 Chromium processes instead of 20). Launching Chromium over a pipe makes it exit with its parent: 0 orphans, 2 browsers after the restart. An alternating A/B of pipe vs websocket on warm single-request latency found no difference beyond noise (p50 means 455 vs 422 ms; ranges overlap).

## 7. Defects found by these tests

| # | Defect | Evidence | Fix |
|---|---|---|---|
| 1 | The API held every request for the full 3.5 s wait window even when the queue was hundreds deep (`09` §D.3 says depth ≥ 50 → answer 202 at once; the code never checked) | 10 s burst: median time to *answer* a single request 3.6 s (p95 4.2 s), CPU pinned | Skip the wait when depth ≥ `DEPTH_SYNC_MAX` (50). Re-run: median **0.30 s** (p95 0.54 s). Regression test, mutation-checked |
| 2 | A SIGKILLed worker left its Chromium browsers running | §6 | `pipe: true` |

Measurement mistakes caught along the way (all in `DEAD-ENDS.md`): a circular "model validated" claim (E12), the machine-sleep clock jump and the self-inflicted poll storm (E13).

## 8. What this means for the design

| Claim in `09` / earlier | Measured here |
|---|---|
| Capacity ~240–260/min at 2 vCPU, ~130 at 1 vCPU, ~40 at the floor (render-only, 100-row) | **Whole stack, 25-row docs: ~136–163/min at 2 CPUs, ~70–78/min at 1 CPU, ~44/min at the 1:6 weight floor.** Render-only figures overstated the service's capacity by about 2× |
| 5 s p95 holds up to ~85/min (1 vCPU), ~204/min (2 vCPU), ~11/min (floor) | Holds to **~60/min (2 CPUs), ~40/min (1 CPU), ~20/min (floor, p95 3.3 s)**; borderline at the next step |
| Drain after a 10 s / 1 min / 5 min burst: 1–9 min / 7–53 min / 34 min–4.4 h (modelled) | **91 s after 10 s, 333 s after 60 s (measured); ≈24 min after 5 min (estimate, capped at 5,000)** |
| Sustained interactive burst cannot meet 5 s | Confirmed: p50 21–126 s |
| Priority lane and backpressure | Confirmed |
| Worker crash loses at most the documents in flight; no orphans | Confirmed (after fixing the orphan defect) |
| `CPUWeight` protects the ERP | Not confirmed or refuted: the renderer is throttled as expected; ERP impact unmeasured |

Normal load (2.84 PDFs/min) is ≥ 7× below the *p95 < 5 s* limit even at the contention floor (20/min), and ≥ 15× below the floor's raw throughput (44/min).

## 9. Not tested

Real hardware; documents larger than 25 rows under load; a live Django on the same box; S3 latency; Postgres on a remote RDS; long soak runs; a Postgres outage; sustained 5-minute bursts (extrapolated, not run).
