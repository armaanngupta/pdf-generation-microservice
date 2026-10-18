> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 06 — Implementation Plan

**Budget: ~40 hours.** Planned work ~34 h, leaving ~6 h of slack. Slack is real; it
will be consumed.

**Sequencing principle:** measurement gates design, design gates code, and the
document is written *from* evidence rather than alongside it. If time runs short,
phases are cut from the **end**, never from Phase 1 or Phase 6 — those two are what
the submission is actually graded on.

---

## Phase 0 — Planning · *complete*

Output: `.claude/plan/00`–`07`. No code.

---

## Phase 1 — Measure (3–4 h) · **gates everything else**

**Purpose:** replace the prompt's unverified claims (`R`=2–3 s, `M`=~400 MB,
`S`=100 KB–1 MB, OOM at 500+ rows) with measured values. The whole capacity and cost
model in `03` is symbolic until this runs.

**Tasks**
1. Realistic GST invoice template + PO template — real structure (GSTIN, HSN codes,
   CGST/SGST/IGST split, amount-in-words, bank block, T&C). A Lorem-ipsum table would
   give useless DOM weight.
2. Synthetic fixture generator parameterised on line-item count.
3. Dockerised harness. **Runs at both `--cpus=1` and `--cpus=2`** (`--memory=4g`) to
   bracket the real range: production uses `CPUWeight=20`, not a quota, so available
   CPU varies with Django's load. Numbers from the 12-core dev host are never
   quotable. Also: **render the same input twice and diff the bytes** (are PDFs
   byte-reproducible? gates the canary and ledger design), and record `C` and `W`
   separately.
4. Per-process samplers: Chromium process-tree **RSS** at 50 ms (report peak *and*
   p95), and **CPU-time** via `/proc/<pid>/stat` deltas.
5. Sweeps:
   - **Row count:** 5, 25, 50, 100, 200, 350, 500, 750, 1000, 1500 -> wall time,
     **CPU-seconds**, peak/p95 RSS, PDF size, page count, failure point
   - **Mitigation arms:** baseline | HTML/CSS-optimised | chunked | isolated process
     -> decides D3 before it is built (`08` M12)
   - **`--disable-dev-shm-usage` on vs off** -> does the OOM threshold move? Test it;
     do not assume it fixes OOM (`08` M11, `05` F2)
   - **Concurrency:** 1, 2, 3 slots under a 1-vCPU quota -> throughput, p50/p95, knee
   - **Cold vs warm browser** -> what the pool actually buys

**Acceptance criteria**
- `docs/BENCHMARKS.md` with a table and chart per sweep
- Measured **`C` (CPU-seconds)**, `W`, `M`, `S`, `OOM` substituted into `09` §B
- A written verdict: *does the assignment's 2–3 s / 400 MB claim hold?*
- A written verdict: *which OOM mitigation wins — HTML optimisation, chunking, or
  process isolation?*

**Why this is first:** on a fixed 1 vCPU, sustained capacity is exactly
`available_vCPU ÷ C`. A 0.5 CPU-second error moves throughput by ~20% (`03` §C), and
`C` is the only input that can be improved by engineering. Everything in `09` §B is
symbolic until this runs.

---

## Phase 2 — Core single-document path (8–10 h)

**Tasks**
- Fastify API; Zod/JSON-schema validation; structured logging; `/healthz` `/readyz`
- `POST /v1/documents:render?wait=ms` — sync-with-async-fallback (`02` C)
- Content-hash idempotency + dedupe cache
- Postgres `SKIP LOCKED` queue: `lane` column + partial index; **enqueue in the same
  transaction as the job row** (closes `08` G3)
- `pdf.slice` systemd unit: `CPUWeight=20`, `MemoryMax=3G` (`02` §F, `09` §D.2)
- Worker pool: **start at 2 concurrent renders**, make it configurable, test 1–4
- Worker: warm browser pool, page recycling, hard timeout, zombie reaper
- Snapshot to S3 (MinIO locally); PDF to S3; presigned download
- Postgres schema: `jobs`, `documents`, `document_ledger`
- Step 0: snapshot JSON schema, job state machine, API contract, Django client stub
  (no earlier phase covered the Django-side contract)
- `docker-compose.yml`: api, worker, postgres, minio (redis optional); a `/metrics`
  endpoint only — Prometheus/Grafana deferred. Test worker at `--cpus=1` and `--cpus=2`

**Acceptance criteria**
- Single PDF end-to-end, presigned URL available in **p95 < 4 s**
- Repeat request is a cache hit in < 200 ms with zero render
- `docker compose up` works from a clean clone

---

## Phase 3 — Bulk + resilience (6–8 h)

**Tasks**
- `POST /v1/jobs` bulk: one snapshot, fan-out into N child jobs
- Atomic progress counters in Redis (source of truth in Postgres); **polling**
  `GET /v1/jobs/{id}` with a computed ETA, not SSE (`02` §I)
- Per-document availability as each completes (`04` C3 layer 3)
- Streaming zip assembler (yazl, STORE mode, multipart upload — never buffer)
- Split bundles ~25 MB + `manifest.json`
- **Chunked rendering** for high-complexity documents: batching, pdf-lib merge,
  two-pass page-number stamping, carried subtotals
- Complexity pre-scorer and lane routing
- Retry ladder with progressive degradation (`04` C2 layer 4)
- Partial-success semantics + stale-job sweeper (`05` F16)
- Admission control: 200 / 202+ETA / 429 by queue depth (`02` §E); per-tenant limits

**Acceptance criteria**
- 100-document bulk completes; progress streams accurately
- A 1,000-row document renders via the chunked path instead of OOMing
- Killing a worker mid-bulk loses at most one document
- Bundle download resumes correctly with `curl -C -`

---

## Phase 4 — Compliance & security (3–4 h)

**Tasks**
- SHA-256 on final bytes; append-only ledger with `prev_row_hash` chain
- DB role with `INSERT` only on the ledger — enforced in the schema
- Footer QR (URL only, never the hash — `04` C5)
- `GET /v1/verify/{id}` and `POST /v1/verify` (upload a file, get a verdict)
- Ledger appends serialised (advisory lock) so concurrent workers cannot fork the chain
- S3 Object Lock GOVERNANCE (v1) + lifecycle to Glacier Deep Archive (documented as IaC;
  MinIO locally for the behavioural test)
- SSRF hardening: request-interception allowlist, `file://` and link-local blocks,
  JS disabled by default, egress-block documentation
- Pinned Chromium + embedded fonts + synthetic canary

**Acceptance criteria**
- Flip one byte of a stored PDF -> verify endpoint reports tampered
- A template containing `<img src="http://169.254.169.254/...">` is blocked and logged
- Ledger rows cannot be updated or deleted by the service role

---

## Phase 5 — Load test & break it (4 h)

**Tasks**
- k6 scenarios: sustained interactive rate; bulk + interactive mixed; 2x spike
- Run all seven chaos tests from `05`
- **The decisive experiment — a saturation sweep.** Drive arrival from 3 to 50
  PDFs/min and find where interactive p95 crosses 5 s. `09` §B.5 predicts ~70% of
  the effective service rate. That curve, not any scheduling argument, is what
  proves or kills the SLA claim (`08` M3).
- **Burst-and-drain test.** Inject 333 / 2,000 / 10,000 queued PDFs and measure real
  drain time against the `09` §B.4 predictions.
- **The containment experiment.** Fire a 1,000-row document and a 100-doc bulk while
  Django serves traffic; measure how far Django p95 actually moves under
  `CPUWeight=20`. Validates `02` §F — and gives us the Django number we currently
  lack.
- Measure real 100-document bulk wall time against the predicted ~3–6 min.
- Capture the failures as carefully as the successes

**Acceptance criteria**
- `docs/LOAD-TEST.md` with real numbers and graphs
- `docs/DEAD-ENDS.md` — every design that measurement refuted
- At least one documented case where the data forced a design change

---

## Phase 6 — The document (6–8 h) · **the actual deliverable**

**Tasks**
- `APPROACH.md` strictly following the prescribed template, all 8 sections
- `architecture-diagram.png` / `.svg` — components, both data flows, storage, queue,
  caching
- Line-by-line cost table with the arithmetic shown
- AI conversation links, made public
- `README.md` — how to run it, what the evidence files are
- Add `sun337` and `rss-holmes` as collaborators; reply to the email

**Section 1 ("initial understanding") must be written honestly as the pre-research
read.** It is the one section that is worthless if polished after the fact, and the
graders will be able to tell.

---

## Explicitly out of scope

Recorded so `APPROACH.md` section 6 can state them as *choices*, not oversights:

- Authentication/authorisation beyond a service token (the monolith owns identity)
- A web UI (a minimal progress demo page only, if time allows)
- Multi-region, Kubernetes, service mesh, autoscaling IaC beyond documentation
- Template authoring UI
- PAdES/DSC digital signatures (designed in `04` C5, deliberately not built)
- Real AWS deployment — MinIO + Docker Compose locally; AWS as documented design

---

## Cut order if time runs short

```
cut 1st: Phase 4 security hardening beyond the allowlist
cut 2nd: split bundles (keep single bundle + per-file download)
cut 3rd: arm64 benchmark arm of Phase 1
cut 4th: the chunked-render two-pass page numbering (ship chunking without it)
NEVER cut: Phase 1, the decisive Phase 5 experiment, Phase 6
```
