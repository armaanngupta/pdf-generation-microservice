# 02 — Architecture

> Aligned with [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md),
> which is authoritative for capacity and cost. This document carries the component
> detail and data flows.

**Deployment shape:** everything runs as separate processes on the **existing
r6i.large (2 vCPU, 16 GB)** alongside Django. No additional compute instances, no
serverless, no container orchestrator, no load balancer of our own.

---

## A. The central tension (revised)

The original framing of this section claimed that keeping every unit of work under
~3 s made the 5-second SLA achievable through scheduling. **That was wrong on two
counts** (`08` M3, and the capacity result in `09` §B):

1. Scheduling cannot create capacity. The 5 s SLA is a **capacity** property
   (`ρ ≤ ~0.5`), not a queue-ordering property.
2. The system is a **queue-buffered renderer, not a real-time one.** It sustains
   ~20 PDFs/min (**hypothesis-based, superseded: Phase 1 measured ~40/130/260 per min at
   the floor/1/2 vCPU for ~100-row documents — `09` §B.7**)
   against a long-run demand of ~2.84 PDFs/min — roughly **3.5-7× (now ~14× at the floor)
   steady-state
   headroom** if volume is uniform. Bursts raise
   queue depth and drain afterwards. The limitation is **burst latency**, not
   throughput (`09` §A.1, §B.4).

**The real tension, stated correctly:**

| | |
|---|---|
| Sustainable rate | **Measured (`09` §B.7), ~100-row docs:** ~40/min floor, ~130 at 1 vCPU, ~260 at 2 vCPU. (Earlier hypothesis: ~20 planning / ~10 floor / ~40-48 quiet — superseded) |
| Average load | ~2.84 PDFs/min — ~14% of the planning figure, ~6% of 48 |
| Stated peak (arrival rate) | 2,000 PDFs/min — absorbed into the queue, **not** matched by workers. Duration unknown and dominates outcomes |

So the architecture is not optimised for throughput; it is optimised for
**containment and graceful degradation**:

- **Never degrade Django.** A hard cgroup CPU and memory bound (§F).
- **Hold the SLA where it is physically holdable** — p95 < 5 s only up to ρ ≈ 0.3–0.4
  of the service rate (~14-19 PDFs/min at μ = 48; `09` §B.5 corrected), which covers
  the reference workload of ~2.84 PDFs/min with **~5× margin**.
- **Degrade honestly above that** — admission control, a job ID, a computed ETA, and
  notification on completion. Not a timeout, not a 500.

Chunked rendering survives from the original design, but for a **better reason**: on
a 2-slot system a 30-second render consumes 50% of total capacity. Chunking bounds
per-item service time, which reduces queueing variance — the `(1+CV²)/2` term that
`08` M3 identified as the thing actually driving p95.

---

## B. Component map

```mermaid
graph TB
    subgraph EC2["EXISTING EC2 — r6i.large, 2 vCPU, 16 GB"]
        NG["nginx — routes /api/pdf/* to the service"]
        DJ["Django ERP (gunicorn)<br/>CPUWeight 100 — preempts"]
        subgraph SL["systemd slice: pdf.slice<br/>CPUWeight=20 · MemoryMax=3G"]
            API["PDF API — Node/Fastify"]
            W1["Render slot 1"]
            W2["Render slot 2"]
            HV["Heavy path — serialised, chunked"]
            ZIP["Bundle assembler — streaming"]
        end
    end

    subgraph Ext["EXISTING managed services — incremental cost only"]
        PG[("RDS PostgreSQL — new schema<br/>jobs · documents · ledger<br/>queue via SKIP LOCKED")]
        RC[("Redis cache<br/>progress counters only")]
    end

    subgraph S3["S3 — ap-south-1"]
        SN["snapshots/ — TTL 7d"]
        DO["documents/ — Object Lock<br/>monthly bundle to Glacier DA"]
        BU["bundles/ — TTL 7d"]
    end

    BR["SMB client — unreliable connection"]

    DJ -->|"1. snapshot + enqueue IN ONE TXN"| PG
    NG --> DJ
    NG --> API
    API --> PG
    API --- RC
    API --> SN
    PG -.->|"2. FOR UPDATE SKIP LOCKED"| W1 & W2 & HV
    W1 & W2 & HV -->|"3. read snapshot"| SN
    W1 & W2 & HV -->|"4. PDF + SHA-256"| DO
    W1 & W2 & HV -->|"5. ledger row"| PG
    W1 & W2 & HV -.->|"6. progress"| RC
    W1 & W2 --> ZIP --> BU
    BR -->|"7. status poll"| NG
    BR -->|"8. presigned GET, Range-resumable"| DO & BU
```

**Absent by design:** ALB (nginx already exists), dedicated Redis (§E), CloudFront
(`08` M9 — unverified, deferred), autoscaling group, container orchestrator.

**Downloads never traverse the EC2 box.** Clients fetch from S3 directly via
presigned URLs. On a shared 2-vCPU instance this matters more than it would on a
dedicated fleet: serving 18 GB/month of PDF bytes through nginx would compete with
Django for CPU and network.

---

## C. Data flow — SINGLE document

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant D as Django
    participant A as PDF API
    participant Q as Postgres queue
    participant W as Render slot
    participant S as S3

    U->>D: Click "Download Invoice"
    D->>D: Snapshot invoice in one txn
    D->>A: POST /v1/documents:render?wait=3500
    A->>A: content_hash = sha256(tpl_ver + canonical(snapshot))
    alt cache hit
        A-->>D: 200 {download_url} — ~80 ms, zero render cost
    else miss
        A->>S: put snapshots/{id}.json.gz
        A->>Q: INSERT job + enqueue (same transaction)
        W->>Q: SELECT ... FOR UPDATE SKIP LOCKED
        W->>S: get snapshot
        W->>W: render (~2.5 s)
        W->>S: put documents/{id}.pdf
        alt queue was shallow — done inside wait window
            A-->>D: 200 {download_url}
        else queue deep
            A-->>D: 202 {job_id, eta_seconds}
            D->>A: GET /v1/jobs/{id}
        end
    end
    D-->>U: 302 to presigned S3 URL
    U->>S: GET (Range-resumable)
```

The `?wait=` pattern still earns its place: at the reference load the queue is
almost always empty (`ρ ≈ 0.06` at μ = 48, 0.14 at μ = 20), so the common case
completes in one round trip at ~2.6 s plus snapshot/upload overhead. When the queue
is deep the same endpoint degrades to 202 **with a real ETA** computed from the
*observed* completion rate (`09` §D.3), not a hard-coded constant.

The **content-hash cache** matters more here than in a large-fleet design. With only
2 render slots, every avoided render is 4% of a minute's capacity returned.

---

## D. Data flow — BULK (up to 100)

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant D as Django
    participant A as PDF API
    participant Q as Postgres queue
    participant W as Render slots (2)
    participant Z as Assembler
    participant S as S3

    U->>D: "Download 100 invoices"
    D->>D: ONE txn — snapshot all 100 + enqueue
    Note over D: captured_at + per-doc source_version<br/>fixes the "87th PDF" staleness bug
    D->>A: POST /v1/jobs {type:bulk, documents:[100]}
    A->>S: put ONE snapshot blob
    A->>Q: INSERT parent + 100 children, same txn
    A-->>D: 202 {job_id, eta_seconds}

    loop 2 at a time — ~3.5 to 4.2 min for 100 docs
        W->>S: put documents/{doc_id}.pdf
        W->>Q: mark child done
        U->>A: poll GET /v1/jobs/{id}
        A-->>U: {completed, failed, total, eta, per-file URLs}
        Note over U: each PDF downloadable the moment it exists<br/>no 50 MB cliff (Constraint 3)
    end

    Q->>Z: all children terminal
    Z->>S: stream objects to zip (STORE) via multipart
    Note over Z: split ~25 MB parts + manifest.json
    U->>S: GET parts, Range-resumable, retried individually
```

**Honest timing:** a 100-document bulk takes **~3–6 minutes** (100 ÷ 20–40 PDFs/min),
and longer once interactive traffic interleaves, which preempts it. This is *slower* than the previous
multi-worker design claimed, and it is the number we publish. Progress updates and
per-file availability are what make it tolerable.

### Fan-out into N child rows is still correct

| Property | 1 job looping | 100 child rows |
|---|---|---|
| Retry granularity | whole job | one document |
| Progress | manual bookkeeping | free (count terminal children) |
| Partial success | all-or-nothing | 97/100 is a usable state |
| Blocks the interactive lane | **yes, for minutes** | no — one item at a time |
| Process crash | lose everything | lose one document |

With only 2 slots, the "blocks the interactive lane" row is *more* important than it
was with a large pool, not less.

---

## E. Queue design — Postgres, not Redis

Four logical lanes, all rows in one Postgres table with a `lane` column and a
partial index, consumed with `SELECT … FOR UPDATE SKIP LOCKED`:

| Lane | Priority | Slots | Notes |
|---|---|---|---|
| `interactive` | 1 | 2 (shared) | user actively waiting |
| `bulk` | 2 | 2 (shared) | yields to interactive |
| `heavy` | — | **not a lane** (`09` §D.1) | complexity-scored jobs stay in their lane but are flagged exclusive: at most one runs at a time, using one of the 2 shared slots |
| `assemble` | — | 1 | I/O-bound, not CPU-bound |

**Why Postgres and not the existing Redis:** `maxmemory-policy` is per-instance. We
cannot give our keyspace `noeviction` without changing the monolith's cache policy,
and a cache policy of `allkeys-lru` will silently evict queue structures (`08` M8).

**Why Postgres and not SQS** (~$0.06/month, also viable): the enqueue happens **in
the same transaction as the job row**, which eliminates the window where a snapshot
exists but no job does (`08` G3). One store, one transaction, no reconciliation
sweeper required.

Redis is still used — for **ephemeral progress counters only**, where eviction is
harmless because the value is recomputable from Postgres.

**Added RDS load:** ~30,000 inserts/month (~1/min average; ~33/s at peak). Negligible
for a db.r6i.large.

### Admission control

```
queue_depth < 50     -> 200 with download URL (wait up to 3.5 s)
queue_depth 50-500   -> 202 with job ID + honest ETA
queue_depth > 500    -> 429 + Retry-After on NEW BULK only; singles still accepted
per-customer limit   -> caps any one tenant's share of the queue
```

Degrading the batch path to protect the interactive path is the correct trade, and
with 2 slots it is the *only* lever available.

---

## F. Resource containment

```ini
# /etc/systemd/system/pdf.slice
[Slice]
CPUWeight=20       # Django (default 100) wins under contention; PDF uses idle CPU
MemoryMax=3G       # hard cap - memory is not time-shareable
MemoryHigh=2.5G    # reclaim pressure before the hard kill
TasksMax=512       # bounds Chromium process explosion
```

`CPUWeight` shares CPU proportionally under contention and costs nothing when Django
is idle — unlike a hard quota, which throttles the renderer even when no one else
wants the CPU. It also needs **no estimate of Django's utilisation**, which we do not
have. `MemoryMax` stays a hard cap because memory is not time-shareable: a runaway
render must not reach the host OOM killer and take Django with it. See `09` §D.2.

### Render worker internals

```
Worker process (2 slots)
├── Browser pool — 1 browser per slot, page recycled every N renders
├── Pre-flight complexity scorer -> normal | heavy(serialised) | reject
├── Render executor
│   ├── network interception allowlist   <- SSRF defence (04 C7)
│   ├── hard timeout (kill, never hang)
│   └── chunked path: batch rows -> render -> pdf-lib merge -> stamp page numbers
├── RSS watchdog (drain + restart before MemoryMax fires)
└── Zombie reaper (orphaned Chromium is a classic leak; TasksMax is the backstop)
```

Chromium flags: `--disable-dev-shm-usage` (test, do not assume it fixes OOM —
`08` M11), `--no-sandbox` only inside the slice, `--disable-gpu`,
`--font-render-hinting=none` for determinism, `--js-flags=--max-old-space-size=N` to
fail fast rather than swap the host.

---

## G. Storage layout

```
s3://tranzact-pdf-{env}/
├── snapshots/{yyyy}/{mm}/{dd}/{job_id}.json.gz   TTL 7d   — replay & debugging
├── documents/{yyyy}/{mm}/{doc_id}.pdf            Object Lock (GOVERNANCE, v1)
├── archive/{yyyy}-{mm}.tar                       monthly bundle -> Glacier Deep Archive
└── bundles/{job_id}/part-{n}-of-{m}.zip          TTL 7d   — regenerable
```

**Monthly archive bundling is a cost correction, not a style choice** (`08` M6):
transitioning 30,000 individual objects costs ~$1.50/month in lifecycle requests
while saving only ~$0.34/month in storage. One bundled object per month inverts
that.

Object Lock in **GOVERNANCE** mode for v1 (`08` G9) — COMPLIANCE mode cannot be
undone even by root, so a mistaken retention setting is unfixable for 8 years.

---

## H. Tech stack & why

| Layer | Choice | Reason | Trade-off |
|---|---|---|---|
| Runtime | Node 22 + TypeScript | Puppeteer is Node-native | — |
| API | Fastify | Low overhead matters on a shared 2-vCPU box | Smaller ecosystem than Express |
| Process mgmt | **systemd slice** | Hard CPU/memory bounds; already on the host | Linux-specific |
| Queue | **Postgres `SKIP LOCKED`** | Zero new services; transactional enqueue closes `08` G3 | Polling overhead; shares RDS |
| Progress | **existing Redis** | Free; eviction-tolerant by construction | Not a source of truth |
| Render | Puppeteer, pinned Chromium | Mandated (R4); pinning serves reproducibility | Heavy dependency |
| Templates | Handlebars, auto-escaped | Logic-less, versionable, injection-resistant | Deliberately limited |
| PDF ops | `pdf-lib` | Merge chunks, stamp page numbers, embed QR | Pure JS |
| Zip | `yazl` streaming, STORE | Never buffer; PDFs are already compressed | — |
| Metadata + ledger | Postgres, new schema on existing RDS | Transactions + append-only role | Shares RDS |
| Local dev | Docker Compose | api, worker, postgres, minio (redis optional) — benchmarks at **both `--cpus=1` and `--cpus=2`** (no quota exists; `CPUWeight` only) | — |

**Removed from the earlier stack:** BullMQ + dedicated Redis (§E), ALB, autoscaling,
Graviton/Spot (no additional instances are permitted).

---

## I. API surface

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/documents:render?wait=ms` | Single render, sync-with-fallback |
| `POST` | `/v1/jobs` | Bulk render, always async |
| `GET` | `/v1/jobs/{id}` | Status + per-document state + **ETA** |
| `GET` | `/v1/jobs/{id}/manifest` | What exists, what failed, what to resume |
| `GET` | `/v1/documents/{id}/download` | 302 to presigned, Range-resumable URL |
| `GET` | `/v1/verify/{id}` · `POST /v1/verify` | Tamper check (`04` C5) |
| `GET` | `/healthz` `/readyz` `/metrics` | Ops |

Progress is delivered by **polling**, not SSE: on a shared box, holding hundreds of
open SSE connections competes with Django for file descriptors and memory for no
real benefit at ~3 PDFs/min. Poll interval adapts to the returned ETA.

All mutating endpoints take an `Idempotency-Key`; the API also derives a content
hash independently, so a retried request never double-renders.
