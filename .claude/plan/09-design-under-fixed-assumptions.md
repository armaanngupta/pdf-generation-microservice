# 09 — Final Design: Queue-Buffered PDF Service, Co-Resident with Django

**This document is authoritative.** It overrides any conflicting statement in
`00`–`08`, which are retained as a record of reasoning.

> **Revision note (this version).** The previous version sized the system against
> *instantaneous peak arrival rate* and reported a "67–111× CPU shortfall". That
> framing was wrong — see §A.1. It compared peak arrivals against a worker pool that
> is **deliberately designed to buffer bursts**, which is not a like-for-like
> comparison. The underlying arithmetic is preserved in §B.3, correctly labelled.
> The previous version also built an **unmeasured model of Django CPU contention**
> and let it select a 75% CPU quota. That model is removed (§D.2): we have no
> measurement of Django's utilisation and should not have invented one.

> **PHASE 1 UPDATE — measured values supersede the hypotheses (`docs/BENCHMARKS.md`).**
> Phase 1 measured what the earlier revisions only assumed, and the assumed `C = 2.0`
> CPU-s / `W = 2.5 s` were **wrong for typical documents** (measured `C` ≈ 0.3–0.5 CPU-s,
> `W` ≈ 0.1–0.5 s for ≤100 rows; 2–3 s only at ~750–1000 rows). Every number in §A, §B.2,
> §B.4 and §B.5 that was derived from `C = 2.0` is **superseded by §B.7**; those sections are
> kept, labelled, as the reasoning trail. What survives unchanged: the queue-buffered
> design, the arithmetic of §B.3, the cost model, and the conclusion that the stated peak
> cannot be rendered immediately on this host (it now needs ~16 vCPU, not ~83).
>
> **Caveat that governs all measured numbers:** they were taken in Docker on a dev laptop
> under `--cpus=N`, not on an r6i.large (an AWS vCPU is a hyperthread). Treat them as
> **ESTIMATE — unverified** until `bash bench/sweep.sh` is rerun on an r6i.large-class
> instance; §B.7 shows the result if the real vCPU is 2× slower.

> **PHASE 5 UPDATE — whole-stack load tests supersede the render-only capacity in §B.7
> (`docs/LOAD-TEST.md`).** Phase 1 measured the *renderer*; Phase 5 measured the *service* (API,
> worker, Chromium, Postgres, storage, request handling, on a CPU-limited box). The service's
> capacity is about **half** the render-only figure, because receiving and bookkeeping requests
> costs roughly half the CPU. §B.8 carries the current numbers. Everything about the design that
> was not a capacity figure (queue, priority, admission control, snapshots, bundles, ledger) held.
> Two defects the load tests found are fixed (`docs/DEAD-ENDS.md` E10, E11).

## Governing constraints

| # | Constraint | Class |
|---|---|---|
| 1 | Runs on the **existing r6i.large (2 vCPU, 16 GB)** alongside Django. No second fleet, no serverless | **[D]** directed |
| 2 | **₹12,500 (~$150)/month** attributable to **one customer**. HR-confirmed. Never multiplied by a customer count | **[F]** confirmed |
| 3 | Reference workload **~30,000 PDFs/month** for that one customer | **[F]** confirmed |
| 4 | Stated peak **1,000 single + 10 bulk/min × 100 = 2,000 PDFs/min**. **Duration and frequency UNSPECIFIED** | **[F]** rate; duration unknown |
| 5 | ~2–3 s and ~400 MB per PDF; 500+ line items can OOM Puppeteer | **[F]** supplied estimates |
| 6 | 5 s single-download start; bulk progress + reasonable completion; unreliable downloads; consistent snapshots; tamper-evidence; compliance archive | **[F]** assignment |

**[F]** assignment fact · **[D]** directed · **[A]** assumption · **[C]** calculated ·
**[H]** unverified hypothesis

---

## A. What this system is

**A queue-buffered renderer, not a real-time one.** Requests are accepted
immediately and durably; a small bounded worker pool renders them at a sustainable
rate; bursts raise queue depth and drain afterwards.

```
Long-run demand   30,000 PDFs/month                                      [F]
                  = 2.84 PDFs/min over business hours (22d x 8h)   [A, see B.1]
Sustainable rate  for a ~100-row invoice (C ~ 0.5 CPU-s, measured):       [M, see B.7]
                    ~40/min   at the CPUWeight floor (Django saturating, ~0.33 vCPU)
                    ~130/min  at 1 vCPU (measured 129)
                    ~260/min  at 2 vCPU (measured 260)
                  documents with ~1000 rows cost ~6x more (C ~ 3 CPU-s)

STABILITY MARGIN  ~14x at the floor, ~40x at 1 vCPU  (typical documents)   [C]
                  ~7x at the floor if the real vCPU is 2x slower          [ESTIMATE]
```

> **Revision history of this block.** (1) Original: "~20/min, ~7x", built on `C = 2.0`
> **[H]**. (2) Post-audit: "~10 floor, ~40-48 quiet" — still `C = 2.0`. (3) Phase 1: the
> block above, built on measured `C`. [M] = measured in Docker on a dev laptop (see the
> caveat at the top of this file); the sustained-contention floor is a model, not a
> measurement (no live Django was present).

The system is **comfortably stable** against the workload it actually serves. It is
not close to overload in steady state.

**The real limitation is latency during a burst, not throughput.** That is what §B.4
and §B.5 quantify, and it is the honest headline.

### A.1 The error in the previous framing

```
Concurrency to render ALL peak arrivals with ZERO queueing
  = arrival_rate x render_time = 33.33/s x 2.5 s = 83 concurrent      [C, valid]
  Memory implied                = 83 x 400 MB    = 33.2 GB            [C, valid]
```

That arithmetic is correct, and it is preserved in §B.3. **What was wrong was
treating it as a provisioning requirement.** Nothing in the assignment requires
every arriving PDF to begin rendering immediately. The assignment asks for a 5-second
*start* on single downloads and "reasonable time" for bulk — both of which a queue
can satisfy under normal load, which is the condition that holds almost all the time.

Reporting a "67–111× shortfall" compared a buffering design against a
zero-queueing design it was never trying to be. Carried into `APPROACH.md` it would
have read as a system that cannot work, when in fact it has large steady-state
headroom (~14× at the contention floor on measured `C`; was ~7× on the hypothesised `C`).

**What survives from that analysis, and matters:** during a burst, interactive
latency degrades, and for a *sustained* interactive burst the 5-second target cannot
be met on this hardware. That is a genuine, bounded conflict (§B.5, §C) — far
narrower than "67–111× short", and worth stating precisely.

---

## B. Capacity

### B.1 Demand

```
Reference: 30,000 PDFs/month                                            [F]
  spread over 22 business days x 8 h  ->  2.84 PDFs/min                 [A]
  spread over the full month (24/7)   ->  0.69 PDFs/min                 [A]
```

Both are **assumptions about distribution**, not facts. The assignment gives a
monthly total and a peak rate, never a distribution. We plan against the
business-hours figure (2.84/min) as the more conservative of the two.

**Biggest hidden sensitivity: clustering.** Both figures assume a uniform spread. If
the month's volume is concentrated around filing deadlines **[H, unvalidated]**:

```
30,000 over 5 business days x 8 h  ->  12.5 PDFs/min
30,000 over 3 business days x 8 h  ->  20.8 PDFs/min
   vs measured capacity (B.7): floor ~40/min -> rho 0.31 / 0.52 ;  1 vCPU ~130/min -> 0.10 / 0.16
   if the real vCPU is 2x slower (floor ~20/min): rho 0.63 / 1.04  <- saturated
```

The headroom headline holds for the uniform case and for moderate clustering. Only
heavy clustering *combined with* a contended, slower host saturates the service. Ask the
product team (Section 2 of `APPROACH.md`) and instrument arrivals by hour/day.

### B.2 Worker pool sizing

> **SUPERSEDED BY §B.7 (Phase 1).** The figures in this section (`C ≈ 2.0`, `W = 2.5 s`,
> `W/C = 1.25`, 250 MB per browser, 60/48/36/21 PDFs/min) were hypotheses. Measured:
> `W < C` (one render already uses several cores), an extra browser costs ~100–145 MB, and
> parallel renders *reduce* throughput for ≤350-row documents. Kept as the reasoning trail.

Puppeteer rendering is predominantly CPU-bound, but a render also does non-CPU work
(snapshot fetch from S3, PDF upload, page setup). So:

```
W = wall-clock per render     = 2.5 s           [F, supplied estimate]
C = CPU-seconds per render    ~ 2.0 s           [H, ~80% of W - Phase 1 measures it]

Useful concurrency ~ vCPU x (W / C) = 2 x 1.25 = 2.5
```

**Start with 2 concurrent renders; test 3.** Beyond that, extra workers add context
switching and memory pressure without adding throughput, because only 2 vCPUs exist.

**Memory at that concurrency:**

```
2 concurrent x ~400 MB working set      =  0.8 GB     [F-derived]
+ pooled Chromium base, ~250 MB each    =  0.5 GB     [H, estimate]
                                           --------
Peak PDF-service footprint              = ~1.3 GB
```

Against 16 GB with Django (~3 GB **[A]**) and OS (~1 GB **[A]**), roughly **11 GB
remains free**. Memory is not scarce at this concurrency.

> **Caveat on the 400 MB figure [F, supplied].** It is an approximate *temporary*
> consumption, almost certainly a peak rather than a steady value, and it will not
> add perfectly linearly across workers — Chromium shares pages between processes,
> and a 20-row invoice and a 500-row one differ by far more than any average
> suggests. Phase 1 measures peak **and** p95 RSS per render rather than assuming
> additivity.

**Throughput:**

```
Throughput = min( available_vCPU / C ,  workers / W )
  2.0 vCPU (host quiet)  ->  CPU bound 60/min, WORKER bound 2/2.5 s = 48/min  -> 48/min
  1.2 vCPU (illustrative)->  0.60 PDFs/s = 36/min                             [C]
  0.7 vCPU (illustrative)->  0.35 PDFs/s = 21/min                             [C]
  0.33 vCPU (FLOOR: Django saturating; CPUWeight 20 vs 100 -> 20/120 of 2 vCPU)
                         ->  ~10/min                                          [C]
```

The 1.2 and 0.7 vCPU availabilities are **illustrative, not measured** (we have no
Django utilisation data). Only the 0.33 floor follows from the weights alone.

**Wall-clock stretches under CPU starvation.** If both workers share ~0.7 vCPU, each
gets ~0.35 and a render of C = 2.0 CPU-s takes ~5.7 s wall-clock — over 5 s with an
*empty* queue. Latency figures in B.5 assume the uncontended W = 2.5 s and are only
valid in that regime. The operational lever is to drop to **1 worker** when Django is
busy (~3.4 s render on 0.7 vCPU). Phase 1/5 measure the actual crossover.

**Plan against ~20 PDFs/min** as the planning figure and ~10/min as the floor;
measure the real values.

### B.3 The zero-queueing calculation — preserved, correctly labelled

```
PEAK ARRIVAL (upper bulk bound, as directed)                             [F]
  1,000 single/min + (10 x 100) bulk/min = 2,000 PDFs/min = 33.33 PDFs/s

IF every arrival had to start rendering immediately:
  concurrency = 33.33 x 2.5 s = 83 concurrent renders                    [C]
  memory      = 83 x 400 MB   = 33.2 GB                                  [C]
  -> would need ~67-83 vCPU and >2x the host's RAM
```

**This is not a requirement of this design and is not a provisioning target.** It is
the capacity a *zero-queueing* architecture would need, recorded to show why we did
not build one: it is impossible on this host **and** would cost $183–757/month
against a $150 ceiling. Both facts argue *for* the queue, not against it.

### B.4 Burst sensitivity — illustrative scenarios

> **The tables below use the hypothesised μ = 20 and 40/min and are SUPERSEDED by the
> measured-capacity tables in §B.7.** The formulas and the conclusion (burst *duration*
> dominates everything) are unchanged; the drain times are 2–8× shorter on measured μ.

**The assignment specifies a peak rate but never its duration or frequency.** We do
not know it and do not assume it. The scenarios below are **illustrative, not
measured**, and show how sharply outcomes depend on that unknown.

Model: arrivals at 2,000/min for duration `T`, then back to 2.84/min.

```
backlog    = (2,000 - mu) x T
drain_time = backlog / (mu - 2.84)
```

**At μ = 20 PDFs/min (conservative):**

| Burst `T` | PDFs arriving | Backlog | Drain time | Last arrival's wait (backlog/μ, FIFO) |
|---|---|---|---|---|
| 10 s | 333 | 330 | 19 min | ~16.5 min |
| 1 min | 2,000 | 1,980 | **1.9 h** | ~1.65 h |
| 5 min | 10,000 | 9,900 | **9.6 h** | ~8.25 h |

**At μ = 40 PDFs/min (host quiet):**

| Burst `T` | Backlog | Drain time | Last arrival's wait |
|---|---|---|---|
| 10 s | 327 | 8.8 min | ~8.2 min |
| 1 min | 1,960 | 53 min | ~49 min |
| 5 min | 9,800 | **4.4 h** | ~4.1 h |

> **Admission control bounds these tables (§D.3).** Above the 5,000-job hard cap
> everything is rejected with 429, so the backlog never exceeds ~5,000 (4.2 h to drain
> at μ = 20) and the 5-minute row above is really "~5,000 queued + ~5,000 rejected".
> The bulk cap (500 queued) bounds bulk-only backlog at 25 min at μ = 20. The tables
> show the *uncapped* arithmetic; **rejected requests are the cost of the cap**, and
> the Django client must retry with backoff on 429.

**Reading this honestly:** burst *duration* dominates everything. A 10-second spike
is a nuisance; a 5-minute spike is an outage-grade backlog. Doubling worker
throughput roughly halves drain time but does not change the shape — while the burst
lasts, arrivals run 33–100× the service rate, so **no worker pool that fits on this
host avoids a backlog.** The only question is how long it lasts.

### B.4.1 What the monthly volume does and does not tell us

```
30,000 PDFs/month / 2,000 PDFs/min = 15 minutes of full-rate peak per month
```

**The limits of this inference, stated plainly:**

- It holds **only if the 30,000/month and the 2,000/min refer to the same
  population.** HR confirmed 30,000 is per-customer; the peak figure carries no
  customer qualifier. If the peak is platform-aggregate while the volume is
  per-customer, **this bound does not apply at all.** ← *needs clarification*
- It bounds **total** time at peak across a month. It says nothing about whether that
  is one 15-minute event or ninety 10-second ones — and §B.4 shows those have very
  different consequences.
- It says nothing about *when* peaks occur.

**It is therefore weak evidence that bursts are short, not proof.** We treat "bursts
are brief and infrequent" as a **working assumption requiring validation [A]**, not
an established fact.

### B.5 Latency — the four regimes the assignment cares about

> **The M/M/2 tables below assume `W = 2.5 s` and are SUPERSEDED by §B.7**, which
> recomputes the p95 thresholds on measured service times. The *method* (p95, not mean) and
> the regime structure are unchanged.

| Regime | Condition | Expected single-doc latency | 5 s target |
|---|---|---|---|
| **Normal load** | ~2.84 PDFs/min, ρ ≈ 0.06 at μ = 48 (0.14 at μ = 20) | queue wait <0.2 s + 2.5 s render ≈ **2.7 s** (excludes snapshot PUT, poll interval, PDF PUT, presign/302: add ~0.5–1 s) | ✅ **met, ~1–2 s margin** — assumes uncontended W = 2.5 s |
| **Bulk backlog, interactive prioritised** | queue full of bulk work | wait for next free slot (~1.25 s avg, 2.5 s worst) + render ≈ **3.8–5.0 s** | ⚠️ **marginal — this is exactly what the priority lane buys** |
| **Interactive burst** | 1,000 singles/min | priority cannot help — all the same class. The 100th request waits ~5 min | ❌ **not met, and not achievable on this host** |
| **Sustained overload** | arrivals > μ indefinitely | unbounded growth | ❌ backpressure sheds load (§D.3) |

**Where the 5-second target breaks**, from an M/M/2 model (Poisson arrivals,
exponential waiting, 2.5 s deterministic service added on top; per-server rate
24/min, i.e. μ = 48/min total). Recomputed in the post-audit revision — the earlier
table reported only *means*:

| ρ | Arrival rate | Mean wait | Mean total | **p95 total** | p95 < 5 s |
|---|---|---|---|---|---|
| 0.06 | 2.84/min (normal load) | 0.01 s | 2.5 s | **2.5 s** | ✅ |
| 0.30 | 14.4/min | 0.25 s | 2.75 s | **4.3 s** | ✅ |
| 0.50 | 24/min | 0.83 s | 3.3 s | **7.2 s** | ❌ |
| 0.70 | 33.6/min | 2.4 s | 4.9 s | **12.7 s** | ❌ |
| 0.80 | 38.4/min | 4.4 s | 6.9 s | **19.1 s** | ❌ |

**Rule of thumb (corrected): a p95 under 5 s holds only up to ρ ≈ 0.3–0.4 of the
service rate** — roughly 14–19 PDFs/min at μ = 48. (The earlier "70%" rule was a
*mean* threshold; the mean reaches 4.9 s at ρ = 0.7 but p95 is 12.7 s.) The rule does
**not** scale linearly to μ = 20: that μ arises from CPU starvation, which also
lengthens the 2.5 s service time (B.2), so it must be re-derived from measured W.

Against normal load of 2.84 PDFs/min the margin is **~5× at the p95 threshold**
(14.4 / 2.84). The target is comfortably met in the regime the system normally
operates in, and fails during a burst of *interactive* requests — a condition we can
detect and respond to, but not serve.

**Model caveat:** M/M/2 assumes Poisson arrivals and exponential waits. Real
traffic is bursty and large documents give a heavy service-time tail, so the model is
a first approximation, **to be validated by the Phase 5 saturation sweep**. The
figures above also exclude the snapshot PUT, queue poll interval, PDF PUT and presign/
302 hop — budget ~0.5–1 s more end to end.

### B.6 Bulk completion time

```
100 PDFs / 20 PDFs/min = 5 min      (conservative)
100 PDFs / 40 PDFs/min = 2.5 min    (host quiet)
```

Plus interleaved interactive work, which preempts. **~3–6 minutes for a
100-document bulk**, with per-document availability throughout (§D.5) so the user is
never blocked on the whole set. This meets "reasonable time" and is published, not
implied.

---

### B.7 Capacity on measured service times (Phase 1) — RENDER-ONLY; whole-stack figures are in §B.8

Source: `docs/BENCHMARKS.md`. Reference document: a **100-row invoice** (513 KB, inside the
assignment's 100 KB–1 MB range), warm browser, `C ≈ 0.5 CPU-s`. Capacity `μ = available
vCPU ÷ C`; measured throughput for one render at a time: **129/min at 1 CPU, 260/min at 2
CPUs**.

```
Zero-queue need at the stated peak:  33.33/s x C(0.5) = ~16 vCPU     [C, measured C]
   -> ~8x the host's 2 vCPU even before Django (was ~83 vCPU on C = 2.0 [H])
```

**Service rate μ (PDFs/min)**, and what happens if the real r6i.large vCPU is 2× slower
than the laptop CPU (`C` doubles) **[ESTIMATE — unverified]**:

| Condition | μ, as measured | μ, real vCPU 2× slower | Headroom vs 2.84/min (as measured / 2× slower) |
|---|---|---|---|
| Floor: Django saturating, `CPUWeight` leaves 20/120 ≈ 0.33 vCPU (model) | ~40 | ~20 | 14× / 7× |
| 1 vCPU available | ~120–130 | ~60 | 42× / 21× |
| 2 vCPU available | ~240–260 | ~120 | 85× / 42× |
| Floor, with 10% of documents at 1000 rows (mean `C` 0.75) | ~27 | ~13 | 9.5× / 4.6× |

The document mix (what share of documents are large) is **unknown** and moves these
numbers by 1.5–2×; ask for the real row-count distribution (`01` question 6).

**Burst drain on measured μ** (`backlog = (2000−μ)·T`, `drain = backlog/(μ−2.84)`),
uncapped, for ~100-row documents:

| Burst `T` | μ = 40 (floor) | μ = 130 (1 vCPU) | μ = 260 (2 vCPU) |
|---|---|---|---|
| 10 s | 8.8 min | 2.5 min | 1.1 min |
| 1 min | 53 min | 15 min | 6.8 min |
| 5 min | 4.4 h | 1.2 h | 34 min |

The admission caps (§D.3) bound the backlog at 5,000 jobs (drain 125 / 38 / 19 min at the
three μ) and bulk at 500 (12.5 / 3.8 / 1.9 min); beyond that requests get 429. A 100-document
bulk completes in `100/μ`: ~2.5 min at the floor, ~46 s at 1 vCPU, ~23 s at 2 vCPUs
(~5 min at the floor if the CPU is 2× slower).

**p95 latency for a single document** (M/M/1 on the pooled service rate; render time only,
**excluding** S3, Postgres, queue-poll and presign time, so add ~0.2–1 s; exponential service
is pessimistic for near-constant renders but ignores a heavy-document tail):

| Condition | p95 at normal load (2.84/min) | Arrival rate up to which p95 < 5 s |
|---|---|---|
| Floor | 2.1 s | ~11/min (ρ ≈ 0.27) |
| 1 vCPU | 0.5 s | ~85/min |
| 2 vCPU | 0.25 s | ~204/min |
| Floor, real vCPU 2× slower | **6.7 s — misses 5 s** | ~2/min |
| Floor + 10% large documents | 4.1 s | ~4/min |

**Reading it honestly.** At normal load the 5 s target is met with wide margin whenever
Django leaves about a vCPU free. It is *not* assured in the corner where Django saturates
the CPU continuously **and** the real vCPU is slow **and** large documents are common —
which is exactly why the Phase 5 containment experiment (live Django) and a run on real
hardware are required before `APPROACH.md` claims it. During a bulk backlog an interactive
request waits for at most one in-flight render (non-preemptive): ~0.2–0.5 s for typical
documents, up to ~3 s behind a 1000-row document and ~9 s behind a 4000-row one — which is
why heavy renders must not occupy every slot (§D.4). A sustained interactive burst of
1,000 singles/min still cannot meet 5 s: it needs ~8× this host's CPU.

**Memory** is no longer a capacity constraint for typical documents: ~35–65 MB per render
plus ~100–145 MB per warm browser (≈ 0.3–0.4 GB for two workers) against a 3 GB cap.
It becomes the constraint only for large documents (§D.4).

### B.8 Whole-stack load tests (Phase 5) — current figures

Source: `docs/LOAD-TEST.md`; tables generated from `bench/results/load-*.jsonl`. Unique 25-row
invoices, the API and worker as separate processes with real Chromium in a CPU-limited
container, Postgres outside it, local-disk storage, a load generator on the same box standing
in for Django. **Dev laptop, not an r6i.large** (see the caveat at the top).

| | Measured |
|---|---|
| Throughput at saturation | ~136–163/min (2 CPUs); ~70–78/min (1 CPU); **~44/min** with the renderer at 1/6 of a CPU-hungry neighbour's weight on the same two CPUs (identical in two runs) |
| Single-request p95 < 5 s holds to | ~60/min (2 CPUs); ~40/min (1 CPU); ~20/min at the 1:6 floor (p95 ≈ 3.3 s, median ≈ 2.1 s). The knee is at ~120/min (2 CPUs) and ~80/min (1 CPU) |
| Headroom over normal load (2.84/min) | ≥ 7× on the p95 criterion at the floor (20/min); ≥ 15× on raw floor throughput (44/min); far more with a quiet neighbour |
| Stated peak, 10 s burst (365 docs) | queue peaks at 343; **drains in 91 s**; interactive latency p50 21 s / p95 36 s; bulk p50 70 s |
| Stated peak, 60 s burst (2,000 docs) | queue peaks at 1,174; **drains in 333 s**; interactive p50 126 s / p95 220 s; bulk p50 336 s; **7 of 10 bulk requests shed with 429**, no single rejected |
| Cost of receiving a burst | service rate falls from ~212–227/min (draining) to ~114–130/min while 1,000/min arrive: ~40% of the box |
| 5-minute burst | **ESTIMATE:** the 5,000-job cap fills; ≈ 24 min to drain at ~212/min; later arrivals get 429 (was "9.6 h" on the unmeasured rate) |
| Sustained interactive burst vs the 5 s target | **Not met**, confirmed: the request is *answered* in ~0.3 s (202 + ETA) but the document arrives after its place in the queue |
| Worker `SIGKILL` mid-bulk | 60/60 documents, 2 retried, bundle published, ~14 s; Chromium now exits with its parent (was: 2 orphaned browsers) |
| CPU-weight containment of the ERP | the renderer is throttled as designed; **the neighbour's own slowdown was not cleanly measured** (baseline varied 98M–148M with laptop clock speed) |

The B.4/B.5/B.7 drain and p95 tables above are retained as the render-only reasoning trail; use
this section for any figure that goes into `APPROACH.md`.

## C. Requirement conflicts that remain

Narrower than previously reported, but real:

1. **Sustained interactive burst vs. the 5 s target.** At 1,000 singles/min the
   target cannot be met on 2 shared vCPUs. Closing it needs ~67–83 vCPU
   ($183–757/month) — over budget **and** excluded by the single-instance
   constraint. **Honest answer: during such a burst we degrade to async-with-ETA and
   say so, rather than claiming a 5 s guarantee.**
2. **Burst duration is unknown and dominates outcomes** (§B.4). This is the single
   most important unvalidated input in the design.
3. **Peak scope is ambiguous** (§B.4.1) — per-customer or platform-aggregate? It
   decides whether the 15-minutes-per-month bound exists at all.

**Not a conflict:** steady-state throughput, memory, and cost. All three have
comfortable margin.

---

## D. Design

```mermaid
graph TB
    subgraph EC2["EXISTING EC2 - r6i.large, 2 vCPU, 16 GB"]
        NG["nginx - routes /api/pdf/*"]
        DJ["Django ERP (gunicorn)<br/>CPUWeight 100 - preempts"]
        subgraph SL["systemd slice: pdf.slice<br/>CPUWeight=20 · MemoryMax=3G"]
            API["PDF API - Node/Fastify"]
            W1["Render worker 1"]
            W2["Render worker 2"]
            ZIP["Bundle assembler - streaming"]
        end
    end

    subgraph Ext["EXISTING managed services - incremental cost only"]
        PG[("RDS PostgreSQL - new schema<br/>jobs · documents · ledger<br/>queue via SKIP LOCKED")]
        RC[("Redis cache<br/>progress counters - OPTIONAL")]
    end

    S3[("S3 - snapshots / documents / bundles")]
    BR["SMB client"]

    DJ -->|"1. snapshot + enqueue IN ONE TXN"| PG
    NG --> DJ
    NG --> API
    API --> PG
    API --- RC
    API --> S3
    PG -.->|"2. FOR UPDATE SKIP LOCKED, interactive first"| W1 & W2
    W1 & W2 -->|"3. read snapshot"| S3
    W1 & W2 -->|"4. PDF + SHA-256"| S3
    W1 & W2 -->|"5. ledger row"| PG
    W1 & W2 -.->|"6. progress"| RC
    W1 & W2 --> ZIP --> S3
    BR -->|"7. status poll"| NG
    BR -->|"8. presigned GET, Range-resumable"| S3
```

Five moving parts, three of which already exist. No new services.

### D.1 Queue — Postgres `SKIP LOCKED`

Two lanes by priority, one table with a `lane` column and a partial index:

| Lane | Priority | Rationale |
|---|---|---|
| `interactive` | 1 | user is actively waiting |
| `bulk` | 2 | throughput-oriented; yields to interactive |

Large documents are **not** a third lane — the complexity scorer routes them to the
chunked path (§D.4) and marks them exclusive, so only one runs at a time and a slow
render cannot occupy both slots.

**Why Postgres, not Redis or SQS:** Redis `maxmemory-policy` is per-instance, so we
cannot set `noeviction` for our keyspace without changing the monolith's cache
policy — and waiting-list eviction loses jobs *silently* (`08` M8). SQS is viable at
~$0.06/month but adds a second durable store to reconcile. Because the queue *is* a
table, the job row and its queue entry are one INSERT. The crash window of `08` G3
(snapshot exists, no job) is closed by **ordering**, not by a cross-store
transaction: the API PUTs the S3 snapshot **first**, then INSERTs the job row. A crash
between the two leaves an orphan snapshot (harmless, 7-day TTL); the reverse failure
(job without snapshot) cannot occur. Note this is **two separate transactions**:
Django's short read-only `REPEATABLE READ` snapshot, then the API's insert, joined by
an HTTP call and an `Idempotency-Key` so Django can safely retry.

**Redis for progress counters is optional and dropped from the MVP.** Progress is
`SELECT status, count(*) FROM jobs WHERE parent_id = $1 GROUP BY status` over ≤100
rows — cheap, always correct, and avoids a write path into the monolith's cache. Add
Redis only if measurement shows polling load matters.

**Claim mechanism (decided):** lease-based, not a long-held transaction. A worker
claims with `UPDATE jobs SET status='running', locked_by=$w, lease_until=now()+$lease
WHERE id = (SELECT id ... ORDER BY lane_priority, created_at FOR UPDATE SKIP LOCKED
LIMIT 1) RETURNING *`, heartbeats while rendering, and a sweeper requeues rows whose
`lease_until` has passed (attempt counter incremented). Idle workers wake on
`LISTEN/NOTIFY` with a 1 s fallback poll, so queue pickup adds ≪1 s.

Added RDS load: ~30,000 inserts/month (~1/min average). Negligible.

### D.2 Resource containment — weight, not a hard quota

```ini
# /etc/systemd/system/pdf.slice
[Slice]
CPUWeight=20       # Django (default 100) wins under contention; PDF uses idle CPU
MemoryMax=3G       # hard cap - memory is not time-shareable
MemoryHigh=2.5G    # reclaim pressure before the hard kill
TasksMax=512       # bounds Chromium process explosion
```

> **Changed from `CPUQuota=75%`.** The previous version set a hard CPU ceiling,
> justified by a model of Django's queueing delay built on **invented utilisation
> figures**. We have no measurement of Django's CPU utilisation and no stated ERP
> latency SLO, so that model should never have driven the design. Removing it is a
> correction, not a softening.

**`CPUWeight` is the better primitive here, on its own merits:**

- It is **proportional under contention and free when idle.** When Django needs CPU
  it preempts; when Django is idle the renderer uses the whole box. A hard quota
  throttles the renderer even when nothing else wants the CPU — pure waste.
- It **requires no estimate of Django's utilisation.** The kernel arbitrates using
  real-time information we do not have at design time. That is strictly better than
  guessing a number and hard-coding it.
- **`MemoryMax` stays a hard cap**, because memory genuinely is not time-shareable
  and a runaway render must not reach the host OOM killer and take Django with it.
  3 GB is ~2× the expected 1.3 GB footprint.

**Trade-off accepted:** under weight-based sharing, PDF throughput varies with
Django's load (the 21–60/min range in §B.2) instead of being a fixed number. We
consider predictability of the *ERP* more valuable than predictability of PDF
throughput, and we publish throughput as a measured range rather than a constant.

**ERP contention remains a real shared-host risk.** We do not model it; we
**monitor** it (§D.6) and keep one simple lever: if Django latency degrades, reduce
worker concurrency from 2 to 1. Measuring Django's actual utilisation is a
**recommendation**, not a precondition for shipping.

### D.3 Admission control and backpressure

```
queue_depth < 50     -> API waits up to 3.5 s: 200 + URL if the render finished,
                        otherwise 202 (at 20-48/min only depth <= ~2 finishes in time)
queue_depth 50-500   -> 202 immediately, job ID + ETA from MEASURED throughput
queue_depth > 500    -> 429 + Retry-After on NEW BULK only; singles still accepted
hard cap 5,000       -> 429 on everything; protects RDS and the host
per-customer limit   -> caps any one customer's share
```

Django's client library must treat 429 as retryable (backoff + jitter, surface "busy,
retrying" to the user) and treat PDF-service unavailability as a degraded feature,
never as an ERP error. Thresholds are placeholders until Phase 1/5 give a measured μ.

Degrading the batch path to protect the interactive path is the only lever available
with 2 slots. ETA uses the *observed* completion rate, not a hard-coded constant, so
it stays correct as throughput varies with host load.

### D.4 Large documents (500+ line items)

1. **Complexity pre-score at enqueue** from the snapshot — rows, images, nested
   tables. No render needed to know a document is risky.
2. **Route high-score documents to exclusive, serialised rendering** — one at a
   time, so a slow render never occupies both slots.
3. **Chunked rendering**: batch rows (~100), render each batch, merge with
   `pdf-lib`, stamp page numbers in a second pass. Peak memory becomes a function of
   *batch size*, not document size — the OOM cliff disappears rather than moving.
4. **Degradation ladder**: single-pass → chunked → chunked with images stripped →
   permanent-fail with a specific, user-facing reason.
5. **Backstops**: hard render timeout (kill, never hang), `MemoryMax` on the slice,
   zombie-Chromium reaper, temp-file cleanup on crash and at startup.

Phase 1 benchmarks **HTML/CSS optimisation vs. chunking vs. process isolation**
before committing to (3) — per-row DOM weight may be the cheaper fix (`08` M12).
`--disable-dev-shm-usage` is **tested, not assumed** to help (`08` M11).

**Phase 1 result (`docs/BENCHMARKS.md` §5) — what it does to this list:**

- **The "500+ rows OOM" claim did not reproduce.** One render at a time at the 3 GB cap:
  every size up to **6000 rows** completes (peak ~3.25 GB at 6000, but W 29 s and C 54 CPU-s
  — it is thrashing); **8000 and 12000 rows fail** with `Printing failed`. Cause unresolved:
  the 6 GB rerun to separate "memory cap" from "intrinsic Chromium limit" is **open**.
- **The measured hazard is concurrency of large renders**: two 2500-row renders fit (2.9 GB);
  two 4000-row renders at 3 GB failed (3 of 4 renders). Incremental memory is roughly
  0.3–0.4 MB/row at 1000 rows, ~0.45 MB/row at 2500, ~0.5 MB/row at 4000.
- **Large renders also cost latency, not just memory**: 1000 rows ≈ 2–3 s and 2.7–3.1 CPU-s,
  4000 rows ≈ 9 s and ~11 CPU-s. One of those in a slot delays everything queued behind it.
- **HTML/CSS-optimised, chunked and isolated-process arms were not run** (no OOM below 6000
  rows, so nothing to mitigate yet).

**Proposed, pending the open items (real template with images; real hardware; 6 GB rerun):**
(a) flag documents of **≥1000 rows** as `exclusive` — at most one runs at a time (the
`jobs_one_exclusive_running` index), leaving the other slot free for interactive work;
(b) a **single-pass row cap of ~3000** (≈1.5 GB incremental, inside the 3 GB slice with
two warm browsers); (c) items 3–4 above (chunking, the degradation ladder) are **demoted
to a stretch goal for documents beyond the cap** — the ladder's chunked rungs exist only if
chunking is built; otherwise those rungs are skipped and an oversize document fails fast
with a specific message. The complexity thresholds in `04` C2 (150/600) were guesses and
are replaced by the measured row counts above.

### D.5 The other required capabilities

| Requirement | Mechanism |
|---|---|
| **Consistent snapshots** | Django serialises all documents in **one short read-only `REPEATABLE READ` transaction**, then POSTs them; the API stores the snapshot in S3 and then inserts the job rows. Workers render only from an immutable, content-addressed S3 snapshot and never read ERP tables. **Implementation note (changed from "one snapshot blob per bulk" in `02`):** one object *per document*, keyed by its content hash (`snapshots/ab/<hash>.json`), plus a small request manifest. With one blob every one of 100 child jobs would fetch and parse the whole 2-5 MB payload (O(N^2) work on a shared 2-vCPU box); per-document objects make each job read only its own input, dedupe identical content across requests, and keep the per-document consistency guarantee because all objects are written from the single Django snapshot before any job row exists. PDF footer prints `Data as of <ts>`. `content_hash = sha256(template_version + canonical(documents))` **excludes `captured_at` and `db_txid`** (they differ on every request and would defeat dedupe); those fields are stored beside it as provenance |
| **Bulk progress** | Truth in Postgres (`count(*) … GROUP BY status` over the child rows); client polls `GET /v1/jobs/{id}` with ETA. Redis counters are optional (see D.1). Each PDF is downloadable the moment it renders |
| **Unreliable downloads** | Presigned S3 URLs direct to client, **Range-resumable**; per-file availability; bundles split ~25 MB + manifest; 7-day retention so re-download never re-renders. Bytes never traverse the shared EC2 |
| **Tamper evidence** | SHA-256 of final bytes → append-only hash-chain ledger in Postgres (INSERT-only role) + S3 Object Lock (GOVERNANCE for v1). Footer QR encodes a verify **URL**, never the hash — embedding the hash would change the bytes being hashed. Ledger appends are **serialised** (a Postgres advisory lock around read-last-hash + INSERT) so two workers cannot fork the chain. **Open (Phase 1 test):** Chromium/`pdf-lib` output may embed creation dates and IDs, so the same input may not give identical bytes; the ledger therefore verifies the *archived original*, never a regenerated copy, until byte-determinism is tested |
| **Verification (built)** | Every PDF footer prints a **QR + URL** `…/v1/verify/<contentHash>`. **Design change from `04` C5, which put the document id in the URL:** the id does not exist until the row is inserted *after* rendering, and pre-generating one breaks dedupe (the losing render of identical content would carry an id that is not the stored row's). The content hash is known before rendering, derives only from the inputs, so it cannot change the bytes it is printed in. Endpoints: `GET /v1/verify/:contentHash` (public; JSON, or a script-free HTML page with a strict CSP for a phone browser) returns issue time, template and renderer versions, the PDF's SHA-256 and ledger sequence, and **no customer data**; `POST /v1/verify[?expected=<contentHash>]` (public, body = the PDF, ≤32 MB) answers `authentic`, `modified` (the file differs from what was issued for that QR; one changed byte or appended bytes are caught), `not_recognised`, `unknown_document`, or `record_integrity_failure`; `GET /v1/ledger/verify` (token) audits the whole chain and names the first broken row. Every public lookup also re-verifies the ledger row's own hash and its link to the previous row (`pdf.verify_ledger_entry`); that does **not** prove later rows were not rewritten, which is what the full audit is for. **Operational requirement:** the host in `VERIFY_BASE_URL` is printed on documents kept ~8 years and must keep resolving. **Not built:** rate limiting on the public endpoints (an nginx `limit_req` rule), and the KMS-signed daily ledger root + RFC 3161 timestamp (without them the ledger proves integrity against our own record only, not against TranZact itself) |
| **Document templates (built)** | `tax_invoice` (`invoice-gst@0.1.0`) and `purchase_order` (`purchase-order@0.1.0`), each with a Zod schema, behind one registry that validation, both renderers and the tests share. A bulk may mix types. Handlebars `{{ }}` auto-escaping is verified per template against hostile input (and by a static check that `{{{ }}}` never appears). Template versions are recorded in the ledger, so **a template that has shipped is immutable: change it only by publishing a new version** |
| **Bulk ZIP bundles (built)** | When every child of a bulk request is terminal, a worker assembles STORE-mode ZIP **parts of at most `BUNDLE_PART_BYTES` (25 MB)** under a **lease** (retry with backoff, then `failed`), so a crashed assembler is recovered and a dropped download costs one part. Each PDF's SHA-256 is **re-checked against the ledgered hash before it is zipped** (a swapped object fails the bundle instead of being shipped). ZIP bytes are deterministic (fixed IST entry time, no compression), so a retry overwrites its own object with an identical one. Partial success is bundled; the manifest (`GET /v1/jobs/:id/manifest`) lists every document with status, error, part, filename, size, SHA-256 and a download URL, so a client can resume "the remaining 13". Bundle state: `pending → building → ready`, or `unavailable` (all failed) / `failed`. **Not built:** 7-day bundle expiry (an S3 lifecycle rule in production; nothing purges the local directory) |
| **Compliance archive** | S3 lifecycle; **monthly archive bundle** rather than per-object Glacier transition (`08` M6: transitioning 30,000 small objects costs ~4.4× what it saves) |
| **Monolith integration** | One HTTP call + a ~150-line Django client library. No shared ORM, no DB coupling, no re-architecture |

### D.6 Monitoring — the short list

CPU and memory of `pdf.slice`; **Django p95 latency** (the shared-host canary); queue
depth per lane; render duration p50/p95/p99; render failure and OOM rate; bulk job
completion time. These are the signals that drive worker-count tuning — nothing else
is instrumented for its own sake.

---

## E. Cost

**Scope:** cost attributable to serving **one customer** at 30,000 PDFs/month,
against a **$150/month hard ceiling**. Not multiplied by any customer count.

**Accounting approach.** EC2, RDS and Redis are **pre-existing** — the ERP needs them
whether or not this service ships — so the primary model charges only *incremental*
cost. Because that choice flatters the result, two stricter treatments are shown
below. Nothing is double-counted: RDS/Redis *instance* cost is excluded in all three
(our marginal load is ~1 insert/min), and only the storage we add is charged.

| # | Line item | Quantity | Unit price (ap-south-1, list) | Monthly |
|---|---|---|---|---|
| 1 | Compute | existing EC2 | — | **$0.00** |
| 2 | Queue | Postgres on existing RDS | — | **$0.00** |
| 3 | Progress cache | existing Redis (optional, see D.1) | — | **$0.00** |
| 4 | RDS incremental storage | ~1.2 GB (jobs + ledger, 8-yr) **[A]** | $0.115/GB-mo | $0.14 |
| 5 | S3 Standard, hot 30 d | 15 GB (30,000 × 500 KB) | $0.025/GB-mo | $0.38 |
| 6 | S3 PUT | ~60,000 (30,000 PDFs + 30,000 snapshots) | $0.005/1,000 | $0.30 |
| 7 | S3 GET | ~66,000 (36,000 downloads + 30,000 snapshot reads) | $0.0004/1,000 | $0.03 |
| 8 | Glacier Deep Archive (monthly bundle) | yr-1 avg ~90 GB | ~$0.0018/GB-mo **[unverified]** | $0.16 |
| 9 | **Data transfer out** | 18 GB (30,000 × 1.2 × 500 KB) | $0.1093/GB | **$1.97** |
| 10 | NAT Gateway | **avoided** — S3 VPC Gateway Endpoint | — | $0.00 |
| 11 | CloudWatch logs + alarms | 100 MB × $0.50/GB + 10 alarms × $0.10 | | $1.05 |
| | **TOTAL INCREMENTAL** | | | **$4.02** |

> **Corrections in this revision** (post-audit; the previous total was $4.81): line 11
> was listed as $2.00 but its stated inputs sum to $1.05 — the extra $0.95 had no
> derivation, so it is removed (add custom metrics explicitly if used, $0.30 each);
> line 6 undercounted S3 PUTs (a snapshot PUT happens per request); line 7 adjusted to
> match; line 4 rounded properly ($1.2 × 0.115 = $0.138).
> **Growth:** line 8 is a year-1 average. Archive volume grows ~15 GB/month, so by
> year 8 (~1.44 TB) it is ≈ **$2.59/month** at the same unit price — total ≈ $6.4,
> still ~4% of the ceiling.

```
Ceiling          $150.00  (Rs 12,500)
Incremental        $4.02  (~Rs 335 at Rs 83.4/$)   -> 2.7% of ceiling
```

**Robustness to the accounting choice:** (EC2 ≈ $101/month **[unverified list price —
re-check]**.)

| Treatment | Monthly | vs ceiling |
|---|---|---|
| Incremental only (primary) | **$4.02** | 2.7% ✅ |
| + EC2 allocated at a **25% reservation** (assumption, deliberately generous) | $29.27 | 20% ✅ |
| + **full EC2** charged (~$101) | $105.02 | 70% ✅ |

The 25% allocation is an *assumed reservation*, not measured usage. At C = 2.0 **[H]**
the service uses 30,000 × 2.0 = 60,000 CPU-s ≈ 1.2% of the instance's monthly CPU, so
a usage-based allocation would be ≈ $1.2. The 25% bracket is used because it is
conservative.

**The budget conclusion holds under every treatment**, including charging the entire
instance to this service. **Sensitivity to PDF size** (stated range; storage, archive
and egress all scale): at 100 KB → total **$2.02**; at 500 KB → **$4.02**; at 1 MB →
**$6.53**. Under 5% of the ceiling throughout. All figures are list-price estimates,
not a measured bill.

---

## F. Requirement feasibility

| Requirement | Status |
|---|---|
| Integrate without re-architecting the monolith | ✅ Satisfied |
| Single + bulk (≤100) generation | ✅ Satisfied |
| Puppeteer + HTML templates | ✅ Satisfied |
| Consistent bulk snapshots | ✅ Satisfied — one read transaction in Django; render from immutable S3 snapshot |
| Tamper-evident PDFs | ✅ Satisfied — hash chain + WORM |
| Bulk progress updates | ✅ Satisfied |
| Resumable bulk downloads | ✅ Satisfied — presigned S3 + Range |
| Compliance archiving | ✅ Satisfied — lifecycle + Object Lock |
| Budget < ₹12,500 | ✅ Satisfied — $4.02 (estimate), robust to accounting choice |
| **5 s single download, normal load** | ✅/⚠️ **Render p95 ≈ 0.3–2 s on measured service times (§B.7), plus ~0.2–1 s of S3/DB/poll overhead not yet measured.** Wide margin when Django leaves ~1 vCPU; **misses 5 s in the corner** of continuous Django saturation + a 2× slower real vCPU. Needs real-hardware and live-Django validation |
| **Bulk "reasonable time"** | ✅/⚠️ **~23 s–2.5 min per 100 typical documents** (`100/μ`, §B.7); ~5 min in the slow-CPU corner. Per-document availability throughout. Needs validation with real I/O |
| **500+ line items without OOM** | ✅ **Measured: single renders pass to 6000 rows at the 3 GB cap** (dev-laptop CPU, one synthetic template). ⚠️ Concurrent large renders fail (2×4000 rows) — handled by the exclusive rule and a row cap (§D.4); images and real hardware untested |
| **5 s during a bulk backlog** | ✅/⚠️ **An interactive request waits for at most one in-flight render** (non-preemptive): ~0.2–0.5 s typical, ~3 s behind a 1000-row document, ~9 s behind a 4000-row one — hence the exclusive rule. Needs the Phase 5 mixed-load test |
| **5 s during a sustained interactive burst** | ❌ **Not guaranteed.** Needs ~67–83 vCPU: over budget and excluded by constraint 1 |
| **Behaviour under sustained overload** | ❌ Not guaranteed — backpressure sheds load by design |
| **Peak scope: per-customer or platform-wide?** | ❓ **Needs clarification** (§B.4.1) |
| **Burst duration and frequency** | ❓ **Needs clarification** — dominates §B.4 |

---

## G. Weaknesses and future improvements

**Weakest part:** burst behaviour depends entirely on an unknown (§B.4). On measured
service times a 10-second burst drains in ~1–9 minutes and a 5-minute burst in ~34 minutes
to 4.4 hours depending on how much CPU Django leaves (§B.7); the numbers were 19 minutes
and 9.6 hours on the original hypothesis. We ship the queue, instrument the actual burst
shape, and revisit with data rather than provisioning for a peak nobody has measured.
The second-weakest part is that **every measured number came from a dev laptop**, not an
r6i.large.

**With two more days:** rerun Phase 1 on an r6i.large-class instance; measure real Django
utilisation; add images and embedded fonts to the template and re-measure; close the
open 8000-row/6 GB question; test worker counts 1–3 with real S3/Postgres I/O; load-test
the latency predictions in §B.7; run HTML-optimised/chunked/isolated arms only if a real
template still fails.

**At 10× load (300,000 PDFs/month ≈ 28 PDFs/min):** on measured `C` this is fine when
Django leaves ~1 vCPU (μ ≈ 130/min, ρ ≈ 0.22) but exceeds the contention floor (μ ≈ 40/min,
ρ ≈ 0.7, p95 > 5 s). **The trigger to move rendering off the shared instance is therefore
"sustained Django load that leaves the PDF slice near its floor", not a fixed volume** —
the single-instance constraint, not the software, is the binding limit. The architecture
does not change; its deployment does: one configuration change rather than a rewrite.
