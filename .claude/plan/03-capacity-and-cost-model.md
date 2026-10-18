# 03 — Capacity & Cost: Method

> **The capacity numbers and the cost table now live in
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md)
> §B and §E.** They are not duplicated here, to prevent the two documents drifting
> apart.
>
> This document retains only the **method** — the symbols, the formulas, and the
> sensitivity analysis — which is still valid and still gates Phase 1.

---

## A. Symbols

| Symbol | Meaning | Source | Assignment's claim |
|---|---|---|---|
| `W` | median render **wall-clock** seconds | Phase 1 | 2–3 s **[F]** |
| `C` | **CPU-seconds consumed** per render | Phase 1 | not stated |
| `M` | peak incremental RSS per concurrent render | Phase 1 | ~400 MB **[F]** |
| `S` | median PDF size | Phase 1 | 100 KB – 1 MB **[F]** |
| `OOM` | line-item count where a single-pass render dies | Phase 1 | "500+" **[F]** |

---

## B. The distinction that matters most

`08` M2 found a material error in the original model: it used wall-clock time to
size CPU. These are two different quantities and they size two different things.

```
Concurrency  = arrival_rate x W      [Little's Law]   -> sizes MEMORY and the browser pool
vCPU demand  = arrival_rate x C                       -> sizes COMPUTE
```

`C < W` because a render includes snapshot fetch, S3 upload and page setup that are
not CPU-bound. **Phase 1 must record wall time and CPU time as separate metrics.**
Conflating them over-sizes compute by the ratio `W/C`.

Worked for the stated peak (33.3 PDFs/s) — **under a zero-queueing assumption**:

```
Concurrency = 33.3 x 2.5 s = 83 concurrent renders  -> 83 x 400 MB = 33.2 GB
vCPU demand = 33.3 x C
    C = 2.0 -> 67 vCPU        C = 2.5 -> 83 vCPU
```

> **What this calculation is, and is not.** It gives the capacity needed to render
> every peak arrival **immediately, with no queueing**. That is **not** a requirement
> of the assignment and **not** a provisioning target for this design. It is kept
> because it shows why a queue is the right answer: matching peak arrivals in real
> time is impossible on this host *and* costs $183–757/month against a $150 ceiling.
>
> **For how the queue-buffered design is actually sized, see `09` §B.2 (worker pool)
> and §B.4 (burst absorption).** An earlier version of the plan reported this as a
> "67–111× shortfall" headline, which compared a buffering design against a
> zero-queueing one it never intended to be (`09` §A.1).

---

## C. Sensitivity

The original doc claimed a 1-second error in render time moved the fleet by ~43
vCPUs and ~$2,600/month. **Both numbers were wrong** (`08` M2): it double-counted
bulk at peak, conflated `W` with `C`, and the dollar figure was never derived.

**Corrected,** for the interactive stream alone (16.7 PDFs/s):

```
+1 CPU-second per render  ->  +16.7 vCPUs of sustained demand
```

Under the current constraints this does **not** translate into a cost delta, because
no additional compute may be purchased. It translates directly into **throughput**:

```
Sustained capacity = available_vCPU / C     (available vCPU varies: CPUWeight, not a quota)
    0.7 vCPU, C = 2.0  ->  21 PDFs/min   (Django busy)
    1.2 vCPU, C = 2.0  ->  36 PDFs/min   (typical)
    2.0 vCPU, C = 2.0  ->  60 PDFs/min   (host quiet)
    conservative planning figure         ->  ~20 PDFs/min   (C = 2.0 [H] — SUPERSEDED:
                                              Phase 1 measured C ~ 0.5 for ~100 rows; see `09` §B.7)
```

**A 0.5 CPU-second error moves sustained capacity by ~20%.** That is why Phase 1
measures `C` before anything else is built — and why `09` quotes throughput as a
**range** (~20–60 PDFs/min) rather than a single fabricated number. It is also why template/HTML
optimisation (`08` M12) is worth benchmarking: on a fixed 1 vCPU, reducing `C` is
the *only* way to increase throughput.

---

## D. Queue depth

```
depth(t) = (arrival_rate - service_rate) x t
drain_time = depth / service_rate
```

Fully worked for the stated peak in `09` §B.6. The key structural decision that
keeps this cheap:

**The snapshot payload lives in S3, not in the queue.** A queue row is ~200 bytes of
metadata. A 10,000-row backlog is ~2 MB in Postgres. Had we put a 50 KB document
payload in each row, the same backlog would be ~500 MB — and on a shared RDS that
would be a real problem.

---

## E. Storage and egress

```
Monthly new data = 30,000 x S
    S = 100 KB -> 3 GB      S = 500 KB -> 15 GB      S = 1 MB -> 30 GB
Egress = 30,000 x re-download_factor x S
    re-download factor 1.2 [A — unverified, instrument it]
```

Retention **[A5]**: ~8 years under GST record-keeping rules. Modelled in `09` §E
with the **monthly-bundle** correction from `08` M6 — transitioning 30,000
individual small objects to Glacier costs ~4.4× what it saves.

---

## F. What Phase 1 must produce

| Output | Feeds |
|---|---|
| `C` — CPU-seconds per render, by row count | sustained capacity, `09` §B.2 |
| `W` — wall-clock p50/p95/p99 | latency model, concurrency |
| `M` — peak **and p95** RSS | `MemoryMax` sizing, `09` §D.3 |
| `S` — PDF size distribution | egress line, `09` §E |
| `OOM` threshold, with and without `--disable-dev-shm-usage` | heavy-lane threshold (test, don't assume — `08` M11) |
| Comparative: baseline vs HTML-optimised vs chunked vs isolated process | decides D3 (`08` M12) |
| Throughput at 1 and 2 concurrent slots under a **1-vCPU cgroup quota** | validates `09` §B.2 |

**Benchmark across the real range.** The production slice uses `CPUWeight`, not a
hard quota, so available CPU varies with Django's load. Run the sweep at `--cpus=1`
**and** `--cpus=2` to bracket the throughput range quoted in `09` §B.2, rather than
assuming a single operating point.

> **Pricing caveat:** ap-south-1 list prices in `09` §E were recorded at planning
> time and must be re-verified before the final cost table ships (`08` M9).
