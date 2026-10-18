# Dead Ends

Things we believed, tried, or built that turned out wrong or unusable. Cited from
`APPROACH.md`. Kept unpolished on purpose: the value is in what the data refuted, and in
who caught it (the AI, the user, or the measurement).

## A. Refuted by measurement (Phase 1)

Evidence: `docs/BENCHMARKS.md`, `bench/results/`.

| # | We believed | Where it lived | What we measured | Consequence |
|---|---|---|---|---|
| A1 | A render costs `C ≈ 2.0` CPU-s and `W ≈ 2.5 s` | `09` §B.2, and every capacity, burst and latency number derived from it ("20 PDFs/min", "~7× headroom", "9.6 h drain", "5–12× margin") | `C` = 0.29–0.54 CPU-s and `W` = 0.08–0.46 s for ≤100 rows on a warm browser. 2–3 s only appears around 750–1000 rows | The capacity model was built on an unmeasured hypothesis labelled `[H]` and then repeated as the headline. The labels were honest; the headline's confidence was not. All derived numbers are superseded (pending re-run on real hardware) |
| A2 | ~250 MB Chromium base per worker, plus 400 MB per render, additive | `09` §B.2 (1.3 GB footprint) | ~100–145 MB per extra warm browser; 32–66 MB per typical render; ~400 MB only at ~1000 rows | Memory sizing by row count, not a constant |
| A3 | 500+ line items crash Puppeteer with OOM (the assignment's claim, accepted as a design driver) | `04` C2, `07` D3 (chunked rendering as "the actual fix") | No failure up to 6000 rows, one render at a time, at 3 GB. Failures at 8000+ rows, and for two *concurrent* 4000-row renders | Chunking was chosen before the failure was reproduced. The measured risk is concurrent large renders, which "run at most one large render at a time" addresses far more cheaply |
| A4 | `--disable-dev-shm-usage` might explain "a meaningful share of the OOM" | `02` §F, `05` F2 | No difference in W, C or memory; no failures either way | Treat as irrelevant for this template; keep the flag only if a container without a large `/dev/shm` forces it |
| A5 | Two workers use two vCPUs because `W/C ≈ 1.25` | `09` §B.2 | `W < C`: a single render already uses several cores. Parallel renders cut throughput for ≤350-row documents | Worker count becomes a measured parameter (re-test with real S3/DB I/O in Phase 2/5) |
| A6 | PDFs would be byte-reproducible once Chromium is pinned | `04` C7, `08` | Only `/CreationDate` and `/ModDate` differ (second resolution) | Canary hashes normalised bytes; the ledger verifies originals; pin the dates in the `pdf-lib` pass if regenerate-and-compare is wanted |

## B. Errors in the plan itself (second audit)

Found by re-deriving `09`'s arithmetic. Full table: `08` S1–S12. Highlights:

- **"5 s holds up to 70% utilisation" was an Erlang-C *mean* (4.9 s), not a p95.** At 70% the
  p95 was ~12.7 s. Found by the AI when asked to audit the maths, not by the earlier AI session
  that wrote it.
- **"60 PDFs/min when the host is quiet" was unreachable with two workers** (cap 48 at
  W = 2.5 s). The worker count and the throughput claim contradicted each other inside `09`.
- **`content_hash` included `captured_at`**, so identical content would never have deduped.
- **The burst table ignored the admission cap defined three sections later** in the same
  document.
- **A cost line that did not follow from its own inputs** (CloudWatch $2.00 vs $1.05).

Earlier, before this session's audit, the same documents had already reversed two bigger
errors (peak-matching reported as a "67–111× shortfall"; an invented Django utilisation
driving `CPUQuota=75%`). See `08` M1–M4 and `CLAUDE.md`. Pattern: each time, a number that
looked precise was an unmeasured hypothesis carried forward until something forced a re-derivation.

## C. Tooling and process mistakes (this session)

| # | What happened | Fix |
|---|---|---|
| C1 | The harness assumed cgroup v2 for limits and OOM events. The smoke run printed `cpuMax: null`. Docker Desktop here is cgroup v1 | Added v1 paths (`cpu.cfs_quota_us`, `memory.limit_in_bytes`, `memory.oom_control`). CPU accounting had already worked through the v1 fallback, which is why the first numbers were usable |
| C2 | A background-task notification ("completed") was read as the sweep finishing. It was the 45-second wrapper command that had launched the detached sweep | Checked the container and result files directly before concluding |
| C3 | The first watcher used a loosely-parenthesised `&&`/`||` condition, so its "done" signal was unreliable | Verified completion from the result files, not from the watcher's exit |
| C4 | The 6 GB / 8000-row run to separate "memory cap" from "intrinsic Chromium limit" never produced a result: the Docker client connection dropped (`unexpected EOF`) and Docker became unresponsive. The VM has ~8 GB; a 6 GB container is likely too much for it | **Open.** Rerun with a smaller limit (e.g. 5g) once Docker is healthy, or on a bigger machine |
| C5 | The throughput metric is `k / batch wall-clock`, so it includes the wait for the slowest render in each batch. It slightly understates a free-running pool | Documented in `BENCHMARKS.md` §1; does not change the direction of any conclusion |
| C6 | Benchmarked on a dev laptop under Docker quotas. `CLAUDE.md` forbids quoting dev-host numbers; Docker quotas bound CPU count, not CPU speed | Every number carries the "dev-laptop CPU" caveat; real-instance rerun listed as required before submission |

## D. Considered and rejected before building

(Reasoning only; no code was written for these.)

- Lambda / separate render fleet: excluded by direction.
- Dedicated Redis + BullMQ: excluded by cost and by the shared-eviction problem (`05` F7).
- CloudFront in front of S3: rejected on *recalled, unverified* prices (`08` M9); now an open question, not a decision.
- PAdES/DSC signatures and blockchain anchoring for tamper evidence: disproportionate (`07` D6).

## E. Tests that proved nothing (caught by mutation)

| # | What happened | Fix |
|---|---|---|
| E1 | The first "concurrent workers each get distinct jobs (SKIP LOCKED)" test passed on the first run. Removing `SKIP LOCKED` from the claim query (a mutation check) left it passing: Postgres re-checks a blocked row and never double-claims it, so that property does not need `SKIP LOCKED` | Replaced by a deterministic test that holds a row lock in one connection and requires a claim from another to return the next job immediately. It passes with `SKIP LOCKED` and fails without it (verified by the same mutation). Lesson: a test that has never failed has not been shown to test anything |
| E2 | A second attempt (8 simultaneous claims, require no false-empty result) also passed without `SKIP LOCKED`: the claims did not overlap enough to collide | Same replacement as E1. Random contention was the wrong tool; a held lock is deterministic |
| E3 | Worker shutdown could stall for a full poll interval: if `stop()` ran before an idle loop had started waiting, the wake-up was missed and the loop slept out its poll. Found because one test took 5.9 s when the job itself failed in 101 ms | `JobNotifier.wait` and the fallback sleep now take an `AbortSignal`, aborted by `stop()` (the same test dropped to 0.9 s) |
| E4 | A "path traversal" test sent `/v1/files/../../etc/passwd` and expected 404 from our key guard; it got 401 because the HTTP layer normalised the path before routing (encoded dots too) | The guard is tested where it lives, on the storage layer (`storage.test.ts`); the route test no longer pretends to exercise it |
| E5 | Network-isolation test: written to pass, then verified to fail with the block disabled (a live local server saw 5 requests). Same discipline as E1 | Kept. Limit: the "hostile text" test cannot tell escaping from the network block, because the block would hide a missing escape; the block is tested separately |
| E6 | After adding bundling, three real-Chromium tests that had passed started failing intermittently (3 of the 6 full-suite runs: one run failed three tests, two runs failed one) with `202 !== 200`. The service was right: it caps the synchronous wait at `WAIT_MAX_MS` (3.5 s) regardless of the `wait=` a caller sends, and a 1000-row render (2.3-5.4 s here) or a cold first render can exceed it | The test helper now follows a 202 by polling the job, as a real client does. Lesson: I had asserted on a timing the design never promised, and my single "all green" run had hidden the flakiness; five consecutive clean runs were needed before trusting it |
| E7 | Several scripted edits (`node -e` with nested quotes, a heredoc) failed on shell quoting; one inserted a stray control character into `app.ts` (`\x027`) that surfaced as a TypeScript "unterminated string" | Edits to source now go through the file tools; scripts are written to files first. Cost: a few minutes, no lasting damage because each failure was caught by the typecheck |
| E8 | `04` C5 specified the footer QR as `https://verify.tranzact.io/d/{doc_id}`. Building it exposed the flaw: `documents.id` is assigned by the INSERT that happens *after* rendering, so the id cannot be printed in the PDF; generating it up front breaks dedupe, because the losing render of identical content would carry an id that never became the stored row's | The QR carries the **content hash** (known before rendering, derived only from the inputs). The plan's own rule ("embed a URL, never the PDF's hash, or you change the bytes you hash") held; the key it chose to put in the URL did not |
| E9 | The first QR test only checked that the encoder's matrix decoded. That proves the matrix, not the page | The e2e test screenshots the *exact HTML the renderer prints* (via `buildHtml`, the method `render()` itself uses), decodes the QR with an independent decoder, follows the decoded URL to the API, and then verifies the real PDF as authentic and a one-byte-changed copy as modified. Limit: it reads the printed HTML, not a rasterised final PDF (no PDF rasteriser in the image) |
