# Results at a glance

Every figure here is quoted from a file in the repository and linked. Nothing is retyped from memory.

!!! warning "Read this first"
    **All measurements come from a dev laptop under Docker with CPU limits, not an r6i.large.**
    The shapes transfer; the absolute numbers do not. Rerunning on real hardware is the first
    thing to do before quoting any of them ([kit](docs/RUN-ON-VM.md), not yet executed).

## Throughput versus demand

Whole-stack capacity (API, worker, Chromium, Postgres, storage) with 25-row documents, against the
long-run demand of ~2.84 PDFs/min. Bars show the highest rate measured in each condition; ranges are
in the labels.

<div class="bars" markdown="0">
  <div class="row"><span>2 CPUs (136–163/min)</span><div class="track"><div class="fill" style="width:100%"></div><span class="val">163</span></div></div>
  <div class="row"><span>1 CPU (70–78/min)</span><div class="track"><div class="fill" style="width:47.9%"></div><span class="val">78</span></div></div>
  <div class="row"><span>CPU-weight floor (44/min)</span><div class="track"><div class="fill" style="width:27%"></div><span class="val">44</span></div></div>
  <div class="row"><span>Long-run demand (2.84/min)</span><div class="track"><div class="fill demand" style="width:1.74%"></div><span class="val" style="left:2.5rem">2.84</span></div></div>
</div>

Headroom at the worst case (the floor, with Django saturating the host): 44 ÷ 2.84 ≈ **15×** on raw
throughput, and 20 ÷ 2.84 ≈ **7×** on the 5 s target. In steady state the system is nowhere near overload.
Source: [Load tests §3](docs/LOAD-TEST.md), [Approach §3.2](APPROACH.md#32-what-was-measured).

!!! note "Why not the Phase 1 numbers?"
    Render-only capacity was 280–490/min for the same documents. The API, database, storage, Node
    processes and request handling cost roughly half the box, so render-only figures overstate
    capacity about 2×. Both are published; the whole-stack ones are the ones to size with.

## The 5-second target

| Regime | Verdict | Evidence |
|---|---|---|
| Normal load (~2.84/min) | **Met.** End to end p50 372 ms, p95 573 ms | [Benchmarks §10](docs/BENCHMARKS.md) |
| Interactive request behind bulk work | **Met.** Interactive jobs run first; the wait is at most one in-flight render | [Approach §3.3](APPROACH.md#33-where-the-5-second-target-holds-and-where-it-breaks) |
| Whole-stack p95 < 5 s holds up to | ~60/min (2 CPUs), ~40/min (1 CPU), ~20/min (floor, p95 3.3 s) | [Load tests §3](docs/LOAD-TEST.md) |
| **Sustained interactive burst** | **Not met, and not achievable on this host** | below |

## Burst and drain at the stated peak

1,000 singles/min + 10 bulk × 100 documents per minute, 2 CPUs, default admission control. Source:
[Load tests §4](docs/LOAD-TEST.md).

| | 10 s burst | 60 s burst |
|---|---|---|
| Single request *answered* (p50 / p95) | 313 ms / 868 ms | 297 ms / 814 ms |
| Interactive document latency p50 / p95 | 21 s / 36 s | 126 s / 220 s |
| Peak queue depth | 343 | 1,174 |
| Time to drain after the burst | **91 s** | **333 s** |
| Bulk requests shed (`429`) | 0 of 2 | 7 of 10 |

- Priority works: interactive requests overtake queued bulk, and none were rejected.
- Backpressure works: bulk is shed first.
- Burst duration decides everything and the brief does not give it. A 5-minute burst is an
  **estimate**, ≈ 24 min (the 5,000-job cap ÷ 212/min), not a measurement.

## Per-document cost

| Document | CPU-seconds | Wall-clock | Memory per render |
|---|---|---|---|
| ~100-row invoice (warm browser) | ~0.3–0.5 | ~0.1–0.5 s | 32–66 MB |
| ~750–1,000 rows | ~2–3 | ~2–3 s | up to ~400 MB |

The brief's "2–3 s and ~400 MB" is true for the large documents, not typical ones.

## Cost

$4.02 per month incremental for one customer at 30,000 PDFs/month: **2.7% of the ₹12,500 (~$150) ceiling**.
Charging 25% of the instance gives 20%; charging the whole instance gives 70%. The budget holds under
every treatment. Line items: [Approach §8](APPROACH.md#8-cost-estimation).

## What the measurements overturned

The evidence is only useful because wrong beliefs were allowed to die. A few of the 25 recorded:

| We believed | Measurement said |
|---|---|
| A render costs 2.0 CPU-s (became the "7× headroom" headline) | ~0.5 CPU-s for typical documents |
| 500+ line items crash Puppeteer | No failure to 6,000 rows one at a time; only concurrent large renders failed |
| The API honoured "depth ≥ 50 → answer at once" | It held every request for the full window (fixed; median answer 3.6 s → 0.30 s) |
| A killed worker leaves nothing behind | It orphaned ~22 Chromium processes (fixed with `pipe: true`) |

Full list with who caught each one: [Dead ends and corrections](docs/DEAD-ENDS.md).
