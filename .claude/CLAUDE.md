# Agent Operating Guide — TranZact PDF Microservice

## What this repo is
A submission for TranZact's SDE Round-1 take-home: a **PDF generation microservice
for an ERP**. Graded deliverables are `APPROACH.md` + `architecture-diagram.*`.
Code is officially optional — we build it anyway, because **its purpose is to
generate measured evidence for the document.**

## Prime directive
> Every number that appears in `APPROACH.md` must trace to either (a) a measurement
> we took, or (b) an arithmetic derivation shown in full. No number may be vibes.

If you cannot measure it, label it `ESTIMATE — unverified` and say so in the doc.
Fabricated precision is the single fastest way to lose this.

## Non-negotiables
1. **Measure before designing.** Phase 1 benchmarks gate Phase 2 architecture.
   The problem statement's "2–3s / ~400MB per PDF" is an unverified claim we test.
2. **Right-size, don't impress.** No Kubernetes, no service mesh, no multi-region,
   no event sourcing. The rubric explicitly rewards right-sizing. Over-engineering
   reads as inability to size systems.
3. **Document dead ends.** The rubric rewards honest failure. When something we try
   does not work, it goes in `docs/DEAD-ENDS.md` and gets cited in `APPROACH.md`.
4. **Keep the AI transcript honest.** The AI usage log is graded. Do not retro-fit a
   clean narrative. Where Claude was wrong and the user corrected it, that exchange
   is an asset — preserve it.

## Governing constraints (fixed by direction — do not relitigate)
1. **No serverless.** Runs on the **existing r6i.large (2 vCPU, 16 GB)** beside
   Django. **No additional compute instances.**
2. **₹12,500 (~$150)/month is a hard ceiling** on cost attributable to **one
   customer**. **HR-confirmed.** Existing EC2/RDS/Redis are pre-existing; the primary
   model excludes them, with an allocated-cost robustness check (`09` §E).
3. Reference workload **30,000 PDFs/month for that same single customer** —
   **HR-confirmed. Never multiply the budget by a customer count; never read 30,000
   as a platform-wide total.**
4. Stated peak **1,000 single + 10 bulk req/min x 100 = 2,000 PDFs/min** (use the
   upper bulk bound). Brief and infrequent, but **duration and timing are UNKNOWN —
   do not invent them.**

## Reading order for any new agent session
1. **`.claude/plan/09-design-under-fixed-assumptions.md` — AUTHORITATIVE.** Capacity,
   cost, and the hard negative result. Read this first; it overrides `00`–`08`.
2. `.claude/plan/02-architecture.md` — components + data flows
3. `.claude/plan/08-audit-and-corrections.md` — errors found in earlier planning;
   do not reintroduce them
4. `.claude/plan/06-implementation-phases.md` — what to do next
5. `.claude/plan/00`–`07` — retained as a record of reasoning, superseded in part

## Repo conventions (once code exists)
- Node 22 + TypeScript (strict, `noUncheckedIndexedAccess`), ESM.
- `src/api` (Fastify), `src/worker` (Puppeteer), `src/shared` (types/schemas),
  `src/templates` (Handlebars), `bench/` (measurement harness), `docs/` (evidence).
- Benchmarks run **inside Docker at both `--cpus=1` and `--cpus=2`** to bracket the
  real throughput range (the slice uses `CPUWeight`, not a hard quota, so available
  CPU varies with Django's load). Never quote a number from the 12-core dev host.
- Record **CPU-seconds (`C`) separately from wall-clock (`W`)**. `C` sizes compute;
  `W` sizes concurrency and memory. Conflating them was a real error (`08` M2).
- Pin the Chromium/Puppeteer version everywhere. Reproducibility is a design goal,
  not an accident.

## The headline (carry this into APPROACH.md)
This is a **queue-buffered renderer, not a real-time one.** **Phase 1 measured `C`**
(`docs/BENCHMARKS.md`): a ~100-row invoice costs ~0.5 CPU-s (not the assumed 2.0), so the
service sustains ~40 PDFs/min at the CPUWeight floor, ~130 at 1 vCPU, ~260 at 2 vCPU,
against a long-run demand of ~2.84/min — **~14x headroom at the floor** (typical
documents; ~7x if the real vCPU is 2x slower; ~9x with 10% 1000-row documents). The 5 s
target is met at normal load with wide margin **except** in the corner of continuous
Django saturation + a slower real vCPU (p95 ~6.7 s). The stated peak would need ~16 vCPU
to render immediately (was ~83 on the old `C`). **Caveat: all measured numbers are from a
dev laptop in Docker, not an r6i.large — rerun `bench/sweep.sh` on real hardware before
quoting them.** Volume clustering (30,000 in 3 days = ~21/min) and the large-document mix
are the live sensitivities (`09` §B.1, §B.7).

**The honest limitation is burst latency, not throughput.** The stated 2,000 PDFs/min
peak is an *arrival rate the queue absorbs*, never a provisioning target. What
degrades during a burst is waiting time, and a **sustained burst of interactive
requests cannot meet 5 s** on this hardware — state that plainly.

**Burst duration is unspecified and dominates everything** (on measured capacity: 10 s
burst -> ~1-9 min drain; 5 min burst -> ~34 min to ~4.4 h, depending on how much CPU
Django leaves; `09` §B.7). Treat "bursts are brief" as a working assumption
requiring validation, never as established fact.

### Two errors already made here — do not repeat them
1. **Peak-matching.** `83 concurrent / 33.2 GB` is the capacity a *zero-queueing*
   design would need. It is NOT a requirement. Reporting it as a "67-111x shortfall"
   compared this design against one it never intended to be (`09` A.1).
2. **Fabricated ERP modelling.** A `CPUQuota=75%` was once justified by invented
   Django utilisation figures. We have no such measurement. Use `CPUWeight=20` — the
   kernel arbitrates without needing the number (`09` D.2).
3. **Carrying a hypothesis as a headline.** `C = 2.0` CPU-s was labelled `[H]` in the
   body but became the "7x headroom / 20 PDFs/min / 9.6 h" headline; Phase 1 measured
   ~0.5 for typical documents. Never promote an `[H]` number into a headline
   (`docs/DEAD-ENDS.md` A1, `08` second audit).

## Current state
- Planning complete and audited twice (`08`, incl. the second audit S1-S12).
- **Phase 1 done on a dev laptop** (not an r6i.large): `bench/`, `docs/BENCHMARKS.md`,
  `docs/DEAD-ENDS.md`, raw data in `bench/results/`. `09` §B.7 carries the measured
  capacity. **Open:** 8000-row/6 GB rerun (Docker dropped), real-hardware rerun, images/
  fonts in the template, HTML-optimised/chunked/isolated arms (only if a real template fails).
- **Phase 2 single-document and bulk paths built and tested**: API (`src/api`), worker
  (`src/worker`), renderer (`src/render`), submit service, migrations 001-003, local storage
  behind a `Storage` interface. 23 unit + 40 integration (real Postgres) + 11 end-to-end
  (real Chromium, in Docker) tests pass; `docker compose up` verified with real `curl`.
  Several tests were mutation-checked (`docs/DEAD-ENDS.md` §E). Measured end-to-end p95
  573 ms (laptop, `docs/BENCHMARKS.md` §10).
- **Bulk ZIP bundles built** (`src/bundle`, migration 004): parts <=25 MB, deterministic,
  per-PDF hash re-check, leased assembly, manifest endpoint. 33 unit + 48 integration + 11
  e2e tests; the e2e suite was run 5x clean after a flaky-test fix (`docs/DEAD-ENDS.md` E6).
  Quote latency as a RANGE (`docs/BENCHMARKS.md` §10.1), not a single run.
- **Purchase-order template built** (`purchase-order@0.1.0`) behind `src/templates/registry.ts`
  (one source of truth for types/versions/schemas). Escaping is tested directly for both
  templates and mutation-checked. Now 41 unit + 52 integration + 12 e2e (real Chromium) tests.
  Templates are pre-release: once shipped, ANY change must bump the version (it is ledgered).
- **Tamper verification built** (Phase 4): footer QR + URL on every PDF (content-hash URL, NOT the doc id: `docs/DEAD-ENDS.md` E8), public `GET/POST /v1/verify`, authenticated full-chain audit `GET /v1/ledger/verify`. 46 unit + 61 integration + 13 e2e tests; mutation-checked. NOT built: rate limiting on public verify, KMS-signed ledger root.
- **Phase 5 load tests done** (`docs/LOAD-TEST.md`, tables generated by `bench/load/report.mjs`). WHOLE-STACK capacity (API+worker+Chromium+DB, 25-row docs, dev laptop): ~136-163/min at 2 CPUs, ~70-78/min at 1 CPU, ~44/min at the 1:6 CPU-weight floor; p95<5s holds to ~60/min (2 CPUs), ~40/min (1 CPU), ~20/min (floor, p95 3.3 s). Render-only numbers (Phase 1) overstate capacity ~2x. The 5 s target is NOT met during the stated-peak burst (interactive p50 21 s / 126 s for a 10 s / 60 s burst); drain 91 s / 333 s. Two defects found and fixed: API waited the full window under a deep queue (E10); SIGKILLed worker orphaned Chromium (E11). Measurement artifacts E12/E13: never trust a run without the clock check. ERP impact under contention is NOT measured.
- **Demo ERP built** (`demo/`, Django, port 3300 in compose; `clients/django/pdf_client.py` is the vendored client): TranZact-styled SPA that visualises the NFRs live (timers, 5 s badge, progress, Range resume, 429 countdown, stale flags, tamper test, stress panel with queue chart). Browser downloads need CORS on `/v1/files/*` (added). 47 unit + 16 Django + 9 browser tests (`npm run test:ui`). The UI shows live measurements on whatever machine runs it; never quote them as benchmarks.
- **Not built:** S3
  implementation, 7-day bundle expiry, chunked rendering (demoted to stretch, `09` §D.4),
  Phase 5 load/containment tests, `APPROACH.md` and the architecture diagram (Phase 6).
- Design change vs `02`: per-document content-addressed snapshots, not one blob (`09` §D.5).
- First three commits exist (`git log`); everything after them is uncommitted.
