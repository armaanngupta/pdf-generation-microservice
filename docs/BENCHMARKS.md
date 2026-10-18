# Phase 1 Benchmarks

Every number below comes from `bench/results/*.jsonl`, produced by the commands in
`bench/sweep.sh` and `bench/sweep-cliff.sh`. The full per-cell tables (all row counts, all
concurrency levels) are generated into [`benchmark-tables.md`](benchmark-tables.md) by
`node bench/report.ts`; this file quotes from them and does not retype them.

## 1. What was measured, and how

| Item | Value |
|---|---|
| Renderer | Puppeteer 24.1.0, Chrome 132.0.6834.83 (pinned), Node 22.13.1, headless, `--no-sandbox --disable-gpu --font-render-hinting=none` |
| Template | One synthetic GST tax invoice (`src/templates/invoice-gst.hbs`): 13 columns, repeated header, `break-inside: avoid` rows, ₹ amounts, no images, system fonts. Deterministic fixtures (seeded PRNG) |
| Where it ran | Docker Desktop (WSL2 VM, cgroup v1) on a 12-core Windows dev laptop, with `--cpus=1` and `--cpus=2` (CFS quota). Memory limit `--memory=4g`, or `3g` to match `MemoryMax=3G` |
| `W` | Wall-clock of `page.setContent` + `page.pdf` for one render (browser already warm unless `--cold`) |
| `C` | Container CPU-seconds per render from the cgroup (`cpuacct.usage`), taken around a batch and divided by `k`. Includes templating, page create/close and ~150 ms of Chromium teardown, so it is the full cost of a render. The memory sampler is **off** during this pass |
| Memory | Sum over all container processes of `Pss` (shared pages divided among sharers) and `Rss` (double-counts shared pages), sampled every 50 ms in a separate pass. "incr PSS" = peak minus the idle baseline, divided by `k` |
| Throughput | `k` renders in parallel per batch, `k / batch wall-clock`. The batch ends when the slowest render ends, so this slightly understates a free-running pool |
| Repetitions | 5 timed + 3 memory reps for the main sweep; 2–3 for the large/cliff runs. Small samples: treat differences under ~15% as noise |

### Threats to validity (read before quoting any number)

1. **Dev-laptop CPU, not an r6i.large — this was not controlled for.** Measured on an Intel
   Core i5-1235U (12th gen hybrid P+E cores, turbo to ~4.4 GHz) in Docker Desktop/WSL2
   (kernel 5.15), with `--cpus=N` as a CPU *time quota*: it limits how much CPU is used, not
   how fast it is, and the quota can land on full fast cores. An r6i.large has 2 vCPUs =
   2 hyperthreads of one Ice Lake Xeon core (CPU model from memory — verify with `lscpu`
   on the instance), i.e. roughly 1.2–1.3 cores of throughput at a lower clock. Absolute
   `W` and `C` on the real instance are therefore likely **higher, plausibly 1.5× (1 vCPU) to
   2.5–3× (2 vCPU)**. **ESTIMATE — unverified**; the 2× case in `09` §B.7 may be too
   optimistic. The shapes (cost per row, cold vs warm, memory per row, determinism) should
   transfer; absolute `W`, `C`, PDFs/min and everything derived from them (capacity, drain
   times, p95) must be re-measured with `bash bench/sweep.sh` on a real r6i.large — ideally
   with Django-like background load under the real `pdf.slice` — before `APPROACH.md`
   quotes them.
2. **One synthetic template.** No images, no custom fonts, no nested tables. A real template
   with logos and embedded fonts will cost more.
3. **Render only.** No S3, Postgres, network, queue-poll or presign time. End-to-end latency
   is measured in Phase 2/5, not here.
4. **CFS quota ≠ `CPUWeight`.** Production shares CPU by weight. `--cpus=N` throttles with a
   hard quota, which penalises bursts of parallel work, so the concurrency results below are
   pessimistic for `k > 1` compared with a weight-shared slice.
5. **Small row counts only reflect this one row shape**, and "rows" is not the only driver
   of cost (images, nesting, font variety would add their own).

## 2. Verdicts on the assignment's claims

| Claim (assignment or our plan) | Measured | Verdict |
|---|---|---|
| A PDF takes 2–3 s | Warm, one render: **0.08–0.24 s** for 5–100 rows at 2 CPUs (0.23–0.46 s at 1 CPU). Reaches 2–3 s only around **750–1000 rows** (1.4–2.9 s) | **Not true for typical documents.** True for ~1000-row documents |
| ~400 MB per PDF | Incremental PSS per render: **32–66 MB** for ≤100 rows; 149–238 MB at 500; 263–401 MB at 1000; 452–625 MB at 1500; ~1.1 GB at 2500; ~2.1 GB at 4000; ~2.9 GB at 6000 | **~400 MB matches ~1000 rows**; memory grows roughly linearly with rows |
| `C` ≈ 2.0 CPU-s per render (our hypothesis, `09` §B.2) | **0.29–0.54** for ≤100 rows; 1.2 at 500 rows; 2.7–3.1 at 1000 rows; 3.2–4.2 at 1500 rows | **Refuted for typical documents** (4–6× lower) |
| ~250 MB Chromium base per worker (our hypothesis) | An extra warm browser adds **~100–145 MB** of peak PSS (k=1→2→3 at 5 rows: +145/+104 MB at 1 CPU, +111/+135 MB at 2 CPUs) | Over-estimated by ~2× |
| Memory adds linearly across workers (our assumption) | Partly: browser overhead adds per worker; render memory adds per concurrent render | Plausible, but see the concurrent cliff below |
| 500+ line items "frequently" crash Puppeteer with OOM | **No failure up to 6000 rows**, one render at a time, at the production 3 GB cap. Fails at 8000 and 12000 rows. Two *concurrent* 4000-row renders at 3 GB: **3 of 4 failed** | **Not reproduced at 500+.** Reproduced only for very large documents, or large documents running concurrently |
| `--disable-dev-shm-usage` may fix the OOM (our hypothesis) | 500–4000 rows, 3 GB, default 64 MB `/dev/shm` vs flag: W and C within run-to-run noise; no failures either way | **No effect observed** |
| W/C ≈ 1.25, so 2 workers use 2 vCPUs (our hypothesis) | Here `W` < `C`: one render already uses several cores (e.g. 25 rows, 2 CPUs: W 0.11 s, C 0.32 CPU-s). Concurrency lowers throughput for small documents (§4) | **Refuted for this harness.** Production adds I/O wait, which may change it; to be tested in Phase 2/5 |
| A browser pool is worth having | Cold browser per render: W 0.44–0.67 s, **C ≈ 1.5 CPU-s**, ~260 MB more incremental PSS than warm, 3–5× lower throughput than warm at 1 CPU (39 vs 129–231/min) | **Yes.** Warm saves ~1.0–1.1 CPU-s and ~260 MB per render |

> **A hypothesis about the assignment's numbers, not a finding:** a browser launched per
> request costs ≈1.5 CPU-s and ≈290 MB here, which is close to "2–3 s and ~400 MB" on a slower
> or contended CPU. If the original service launches Chrome per request, that would explain its
> figures. We have no evidence about how the original service works.

## 3. Single-render cost by row count (warm browser, `k=1`)

From `main-cpus1` and `main-cpus2` (see `benchmark-tables.md` for the rest).

| rows | pages | PDF KB | 2 CPUs: W p50 (s) | 2 CPUs: C (CPU-s) | 2 CPUs: PDFs/min | 1 CPU: W p50 (s) | 1 CPU: C (CPU-s) | 1 CPU: PDFs/min |
|---|---|---|---|---|---|---|---|---|
| 5 | 1 | 84 | 0.08 | 0.29 | 589 | 0.24 | 0.38 | 219 |
| 25 | 2 | 173 | 0.11 | 0.32 | 486 | 0.23 | 0.36 | 231 |
| 50 | 4 | 286 | 0.18 | 0.41 | 343 | 0.27 | 0.40 | 202 |
| 100 | 7 | 513 | 0.22 | 0.49 | 260 | 0.46 | 0.54 | 129 |
| 200 | 12 | 968 | 0.36 | 0.65 | 157 | 0.57 | 0.69 | 102 |
| 350 | 21 | 1649 | 0.62 | 0.93 | 97 | 0.87 | 1.02 | 66 |
| 500 | 29 | 2347 | 0.86 | 1.21 | 69 | 1.09 | 1.19 | 54 |
| 750 | 43 | 3506 | 1.38 | 1.87 | 42 | 1.76 | 2.11 | 30 |
| 1000 | 61 | 4683 | 2.15 | 2.72 | 28.5 | 2.86 | 3.09 | 20 |
| 1500 | 92 | 7017 | 3.33 | 4.17 | 18 | 3.16 | 3.22 | 19 |

- Cost per row is roughly constant at ~0.003 CPU-s/row for 100–1500 rows, on top of a fixed
  ~0.25 CPU-s per render.
- PDF size: 100 rows ≈ 0.5 MB, so the assignment's "100 KB–1 MB" matches ~20–200 rows. Larger
  documents are bigger (1000 rows ≈ 4.7 MB), which also raises egress.

## 4. Concurrency (`k` renders at once)

Throughput in PDFs/min, from the same runs.

| rows | 1 CPU: k=1 | k=2 | k=3 | 2 CPUs: k=1 | k=2 | k=3 |
|---|---|---|---|---|---|---|
| 25 | 231 | 125 | 110 | 486 | 277 | 224 |
| 100 | 129 | 100 | 78 | 260 | 198 | 157 |
| 500 | 54 | 41 | 28 | 69 | 77 | 55 |
| 1000 | 20 | 17 | 15 | 28.5 | 34.2 | 28.1 |
| 1500 | 19 | 15 | 11 | 18 | 21.7 | 19.0 |

- At 1 CPU, more concurrency always lowers throughput.
- At 2 CPUs, `k=2` helps only for ≥500 rows (+12% at 500, +20% at 1000/1500). For ≤350 rows
  `k=1` is best. `k=3` never beats `k=2`.
- Per-render CPU rises with `k` (25 rows, 2 CPUs: C 0.32 → 0.51 → 0.61), so parallel renders
  waste CPU on contention, not just wait for it.
- Caveat (threat 4): the CFS quota exaggerates this. Also, the production worker spends
  time on S3 and Postgres I/O, during which a second worker could use the CPU. **The
  right worker count is a Phase 2/5 decision with the real pipeline, not a conclusion here.**

## 5. Where it breaks (production memory cap: 3 GB, 2 CPUs, one render unless noted)

| Test | Result | Peak PSS |
|---|---|---|
| 500–4000 rows, one at a time, default `/dev/shm` and with the flag | All pass | up to 2.8 GB at 4000 rows |
| 6000 rows | Passes, but **W p50 28.8 s, p95 41.5 s, C 53.7 CPU-s** | 3.25 GB |
| 8000 rows | **Fails** (both reps): `Protocol error (Page.printToPDF): Printing failed` | 3.26 GB |
| 12000 rows | **Fails** the same way | 3.24 GB |
| 2 concurrent × 2500 rows | Pass (4/4) | 2.9 GB |
| 2 concurrent × 4000 rows | **3 of 4 renders failed**, same error | 3.25 GB |

- C at 6000 rows (53.7 s) is ~5× the 4000-row cost (10.8 s) for 1.5× the rows: the render is
  thrashing against the memory cap well before it fails.
- The error is a Chromium print failure, not a container OOM kill. **We do not know
  whether it comes from the 3 GB cap or from an intrinsic Chromium limit** (page count / PDF
  size). A run of 8000 rows with 6 GB was started to separate the two; **the Docker connection
  dropped and it recorded no results — OPEN, rerun** (`bench/results/cliff-single-6g.jsonl`
  holds only a header).
- Practical reading: the stated "500+ rows" is nowhere near this template's single-render
  limit, but **two large renders at once is the real memory risk**. That is a cheaper problem
  than chunking: serialise heavy renders.

## 6. Are PDFs byte-reproducible?

`bench/determinism.ts`, 25-row invoice, five renders (3 in one warm browser spaced across
clock seconds, 2 in fresh browsers):

- **5 distinct raw SHA-256 hashes; 1 distinct hash after zeroing `/CreationDate` and `/ModDate`.**
- The only differing bytes are the two date fields (second resolution). Fonts, `/ID`,
  producer and content are identical.
- Consequences: (a) a canary must hash the **normalised** bytes (or the dates must be
  pinned); (b) the ledger verifies the **archived original**, never a regenerated copy;
  (c) if a regenerate-and-compare guarantee is wanted, pin `CreationDate`/`ModDate` in the
  `pdf-lib` post-processing pass and re-test determinism through that pass.
- Scope: one template, one machine, one Chrome build. Not tested across Chrome versions
  (which is why Chromium is pinned).

## 7. What this changes in the design (proposals for `09`; not yet applied there)

| Area | Before | After (pending the open items) |
|---|---|---|
| `C`, `W` | 2.0 CPU-s, 2.5 s | Row-dependent: ~0.3–0.5 CPU-s typical; use a measured table, not a constant |
| Capacity | 20/min planning, 10/min floor | ~40/min at the `CPUWeight` floor, ~120–130/min at 1 vCPU, ~240–260/min at 2 vCPUs for ~100-row documents (document-mix dependent; **dev-laptop CPU, see threat 1**) |
| Memory | 400 MB + 250 MB per worker | ~35–65 MB typical render + ~100–145 MB per warm browser; size by row count |
| OOM handling | Chunking from the start | Exclusive (one at a time) for large documents; chunking only if a hard row cap is needed beyond what the 6 GB test shows |
| Browser pool | Planned | Confirmed: ~3–4× less CPU per small document (0.36–0.54 vs 1.48–1.56 CPU-s) |
| Worker count | 2 | Parameterise; decide in Phase 2/5 with real I/O |
| Canary / ledger | Hash of PDF | Hash normalised bytes; verify originals |

## 8. Not measured (so not claimed)

HTML/CSS-optimised, chunked and isolated-process arms (no OOM below 6000 rows, so there was
nothing to mitigate yet); images and custom fonts; real S3/Postgres/network time; arm64;
a real r6i.large; free-running (non-batched) pool throughput; behaviour with `CPUWeight`
sharing against a live Django.

## 9. Reproduce

```
bash bench/sweep.sh         # main, OOM/shm, cold, determinism
bash bench/sweep-cliff.sh   # cliff + concurrent heavy + determinism
node bench/report.ts        # regenerate docs/benchmark-tables.md
```

## 10. End-to-end measurements (Phase 2 stack, real Chromium)

From `test/e2e/real-render.test.ts` (printed as `METRIC` lines), run in Docker with
`--cpus=2 --memory=3g`, two workers, API + Postgres + local storage in the loop. **Same
caveats as §1: dev-laptop CPU, not an r6i.large; single run; n is small.** These are not
statistical claims.

| Measurement | Result |
|---|---|
| First render after start (cold browser), 25 rows | 1692 ms |
| 30 sequential single requests (25/100 rows), warm, API→DB→storage→Chromium→response | **p50 372 ms, p95 573 ms, max 582 ms** |
| One 1000-row single document | 2984 ms, 4.6 MB |
| 6 simultaneous 25-row singles on 2 slots | slowest 3359 ms |
| Bulk of 20 × 25-row documents | 5.8 s (≈208 docs/min) |
| `docker compose up` from scratch, `curl`: cold request / identical content under a new key | 1.0 s / 23 ms |

- The warm single-request p50 (372 ms) is ~3× the bare render time in §3 (0.11 s at 25 rows,
  2 CPUs): the difference is the API, Postgres, snapshot/PDF storage and job hand-off.
- The 3.4 s slowest-of-six shows queueing on two slots even at 25 rows: six requests that
  arrive together do not all meet a sub-second target. Consistent with `09` §B.7.
- Storage here is the local disk. S3 PUT/GET latency will add to every number above and is
  **not measured**.
- The test asserts p95 < 5 s and passes with ~9× margin on this hardware. That is a
  statement about this machine, not about an r6i.large (§1, threat 1).

### 10.1 Spread across repeat runs

The first run above is one sample. The suite was then run six more times (same container
settings; one of those runs also produced the bulk-8.2 s figure). Run-to-run spread on this
laptop is large enough that single numbers should not be quoted without it:

| Measurement | Range over the runs |
|---|---|
| Warm single request, API→response, p50 / p95 | **283–424 ms / 424–730 ms** |
| First render after start (cold browser) | 879–1412 ms |
| One 1000-row document | 2.3–5.4 s (five runs: 2315, 2342, 2402, 3139, 5445 ms) |
| 6 simultaneous 25-row singles, slowest | 2.7–3.8 s |
| Bulk of 20 × 25-row documents | 5.8–8.2 s (≈147–207 docs/min) |
| Bundle ready after the last document finished | 0.01–0.15 s (20 PDFs, one 3 MB part) |
| One 40-row purchase order, API→response (5 runs) | 208–354 ms, 3 pages, ~216 KB |

- A 1000-row document can take over 5 s on its own here, so it will often exceed the
  `WAIT_MAX_MS` (3.5 s) window and answer **202**. That is by design (heavy documents go
  async), but it means the "5 s download start" target is not met for 1000-row documents on
  this hardware; they are the documents the exclusive rule exists for.
- The bundle step adds almost nothing: assembling and storing 20 PDFs (STORE mode, CRC,
  SHA-256) is tens of milliseconds.
