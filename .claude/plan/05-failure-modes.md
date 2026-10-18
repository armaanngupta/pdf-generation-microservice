> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 05 — Failure Mode Catalogue

> The rubric names "awareness of failure modes" explicitly. These are the ones that
> actually fire in production HTML-to-PDF services, not a generic risk register.
> Ones marked **[verify in Phase 5]** will be deliberately induced and the result
> recorded as evidence.

| # | Failure | Why it happens | Detection | Mitigation |
|---|---|---|---|---|
| F1 | **Chromium zombie processes** | Browser killed but renderer children orphan; they accumulate until the host dies | process count gauge | explicit reaper; `init` process in container (`--init`); kill by process group |
| F2 | **`/dev/shm` exhaustion** | Docker defaults `/dev/shm` to 64 MB; Chromium uses it for renderer surfaces | OOM with plenty of free RAM | `--disable-dev-shm-usage`, or mount a larger shm. **[verify in Phase 5]** |
| F3 | **Browser memory leak over time** | Long-lived browsers accumulate state across renders | RSS trend per worker | recycle browser every N renders; RSS watchdog drains and restarts |
| F4 | **OOM on large documents** | Memory scales with DOM size | render failure + exit code | chunked rendering (`04` C2); complexity pre-scoring. **[verify in Phase 5]** |
| F5 | **Render hangs forever** | A never-resolving resource, an infinite CSS animation, `await`ing a dead page | no completion, slot held | hard timeout; kill the browser, do not just reject the promise |
| F6 | **Poison document retried forever** | Deterministic failure + naive retry | attempt counter | max 3 attempts with degradation ladder, then permanent-fail with a user-facing reason; DLQ |
| F7 | **Redis evicts queued jobs** | The ERP Redis is a *cache* — almost certainly `allkeys-lru`, and `maxmemory-policy` is **per-instance**, so we cannot exempt our keyspace. Job-data eviction fails loudly ("Missing key for job"); **waiting-list eviction fails silently** (`08` M8) | job count drift; reconciliation sweep | **Avoided entirely: the queue lives in Postgres (`SKIP LOCKED`), not Redis.** Redis holds only ephemeral progress counters, which are recomputable from Postgres, so eviction is harmless by construction |
| F8 | **Thundering herd on retry** | All failed jobs retry at the same instant after an outage | queue depth spike | exponential backoff **with jitter**; per-tenant rate limit |
| F9 | **PDF service starves Django of CPU** | Co-resident on 2 vCPUs; Puppeteer is CPU-saturating | Django p95 latency; slice CPU accounting | `CPUWeight=20` on `pdf.slice` so Django preempts under contention; `MemoryMax=3G` as a hard cap. **Monitor Django p95 as the shared-host canary**; if it degrades, drop worker concurrency 2→1. We do **not** model ERP contention — no measurement exists (`09` §D.2) |
| F9b | **PDF service OOMs the host and kills Django** | A 500+ row render spikes well past 400 MB | slice memory accounting; OOM-killer logs | `MemoryMax=3G` on the slice confines the kill to our processes. `MemoryHigh=2.5G` applies reclaim pressure first (`09` §D.2) |
| F9c | **EC2 instance loss takes down ERP *and* PDF service together** | Co-residency, single instance — no HA by construction | instance health check | **Accepted, not mitigated.** This is the cost of the no-additional-compute constraint; recorded explicitly in `09` §C. Queue state survives in RDS, so in-flight jobs resume on restart |
| F9d | **Render blocks a slot long enough to violate the SLA** | Only 2 slots exist; a 30 s render consumes 50% of capacity | per-render duration histogram | Complexity pre-scoring routes large documents to the serialised heavy lane; chunking bounds per-item service time |
| F10 | **S3 hot-prefix throttling** | Sequential IDs concentrate writes on one partition | 503 SlowDown | date-partitioned prefixes (`02` G); retry with backoff |
| F11 | **Presigned URL expires before a *resumed* transfer** | S3 checks expiry at **request initiation**, so an in-flight download completes even if the URL expires. The real failure is the *new* Range request issued on resume (`08` M5) | 403 on resume, not mid-stream | longer TTL for bundles (6 h); client refreshes the URL from the manifest on 403 and re-issues the Range request |
| F12 | **Clock skew invalidates presigned URLs** | Host NTP drift | sudden 403 cluster | chrony/NTP enforced; alarm on drift |
| F13 | **Missing font renders tofu boxes** | Font present on dev machine, absent in the slim base image | **silent** — output is valid but wrong | fonts embedded in the template bundle; synthetic canary hash check (`04` C7) |
| F14 | **Chromium auto-upgrade changes pagination** | Base image rebuild pulls a new Chrome; line-breaking shifts; page counts change | **silent** — breaks reproducibility and trips the C5 ledger | pin the version; canary alerts on output-hash change |
| F15 | **Django times out building a 100-doc snapshot** | Heavy `select_related` across 100 invoices on a 2-vCPU box | bulk enqueue latency | measure (A3); paginate the snapshot build; stream it to S3 |
| F16 | **Bulk partially completes and stalls** | 97 done, 3 stuck; job never reaches a terminal state | stale-job sweeper | per-job deadline; after it passes, assemble what exists and report partial success explicitly |
| F17 | **One tenant's bulk starves everyone** | 10 bulk jobs x 100 docs from one customer floods the lane | per-tenant queue depth | Per-customer rate limit + cap on concurrent bulk jobs, enforced at admission (`02` E). With only 2 slots this is the *primary* fairness mechanism, not a refinement |
| F18 | **Ledger write succeeds, S3 write fails (or vice versa)** | Two systems, no distributed transaction | reconciliation job | write S3 first, then ledger; an orphan S3 object is harmless, an orphan ledger row is not. Periodic sweep reconciles |
| F19 | **SSRF via customer-supplied template data** | Chromium fetches an attacker URL and renders the response | egress attempts from renderer | request allowlist + SG-level egress block + no IAM reachable from renderer (`04` C7) |
| F20 | **Disk fills with temp PDFs** | Chunked rendering writes intermediate files that are not cleaned on crash | disk gauge | render to buffers where possible; `tmpfs` with a size cap; startup sweep |

---

## Deliberate chaos tests for Phase 5

Each produces a line of evidence for `APPROACH.md`:

1. `SIGKILL` a worker at the 43rd of 100 bulk documents -> job must resume and
   complete; record recovery time.
2. Submit a 1,000-line-item purchase order -> must degrade to chunked rendering,
   not 500.
3. Submit a document with `<img src="http://169.254.169.254/...">` -> must be
   blocked and logged (F19).
4. Point S3 at a dead endpoint mid-job -> must retry, then fail cleanly with a
   usable error, never silently drop.
5. Set Redis `maxmemory` low with `allkeys-lru` and run a BullMQ-style queue on it
   -> demonstrate **silent** job loss, then show the Postgres `SKIP LOCKED` queue is
   unaffected (F7). **This is the most quotable experiment in the set** — it is the
   evidence for D5.
6. Interrupt a 40 MB bundle download at 60% -> `curl -C -` must resume, not restart.
7. **Saturation sweep** — drive arrival from 3 to 40 PDFs/min and plot interactive
   p95. `09` §B.5 predicts the 5 s crossing at ~70%% of the effective service rate. **This curve, not any
   scheduling argument, is what proves or kills the SLA claim** (`08` M3).
8. **Containment test** — fire a 1,000-row document plus a 100-doc bulk while Django
   serves traffic; Django p95 must not move. Validates the cgroup bounds (`02` §F),
   the highest-severity failure mode in the design.
