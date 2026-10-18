# Approach Document

## 1. Initial Understanding

My first read: this isn't really a PDF problem, it's a capacity problem. Making one PDF with Puppeteer is easy. The hard part is that the brief's peak numbers (1,000 single requests a minute plus 5–10 bulk requests of up to 100, at 2–3 s and ~400 MB each) mean a lot of Chromium running at once on one shared 2-vCPU box, on a $150 budget. Even back-of-the-napkin math didn't add up, so I figured the answer had to be a queue with a cap on concurrency, not "render everything the second it arrives."

What I thought would be hard:
1. **Peak load vs. the box and the budget.** I suspected the brief's own numbers fight each other, and I wanted to say that out loud instead of pretending they fit.
2. **500+ line items crashing Puppeteer.** My instinct was to render big tables in chunks and stitch them back together.
3. **The "87th PDF" bug.** Data changing mid-batch. I figured the fix was to snapshot everything up front instead of querying the ERP while rendering.
4. **Flaky connections.** Downloading 50+ PDFs in one go is just asking for it to fail halfway. I expected split, resumable downloads.
5. **Tamper evidence without overcomplicating it.** My first thought was a hash stored somewhere write-once, not full-blown digital signatures.

What I didn't know and wanted to actually measure instead of just trusting the brief:
- whether "2–3 s and 400 MB" holds for normal documents or only huge ones
- how much CPU Django really leaves free
- how long a "peak" actually lasts
- whether the 500+ row crash even reproduces

I was also wary of over-building. The brief clearly rewards right-sizing, so I wanted to stick with what already exists (Postgres, Redis, S3) and skip Kubernetes, serverless and extra instances.

---

## 2. Assumptions & Clarifying Questions

### Assumptions

| ID | Assumption | Risk if wrong |
|---|---|---|
| A1 | The $150/month budget and 30,000 PDFs/month are for **one customer** (HR confirmed). | Every per-customer figure changes. Nothing here multiplies either number by a customer count. |
| A2 | Region `ap-south-1` (Indian SMB customers, data residency). | Prices shift roughly 10%. |
| A3 | Django can snapshot 100 documents in one short read transaction in ~1–2 s. | Bulk submit gets slower. **Measured in the demo ERP** (Django + local Postgres, `REPEATABLE READ`): 58 ms for 100 documents / 3,329 rows, 15–21 ms for single documents. RDS network latency is not included. |
| A4 | PDFs are 500 KB on average and downloaded ~1.2× each; retained 8 years (GST). | Egress and archive cost scale linearly (sensitivity in §8). |
| A5 | Templates are authored by TranZact, not customers. | If customers write templates, the renderer needs a much stricter sandbox (§7). |
| A6 | The existing Redis is a cache (`allkeys-lru` is likely). | Using it as a job queue would silently drop jobs, so the queue lives in Postgres. |
| A7 | No statutory digital signature (DSC) is required; the ask is integrity. | Changes the tamper-evidence design (Decision 5). |

### Questions I would ask before starting

1. **How long and how often is "peak"?** Not stated, and it is the largest unknown: drain time scales linearly with it (§3.4).
2. **What is the real distribution of line items?** "5 to 500+" says nothing about how common 500+ is, which decides how much to invest in large documents (Decision 3).
3. **Should a regenerated invoice show data as of the original generation, or current data?** A product and legal question; the "87th PDF" bug is a symptom of it being unanswered (Decision 1).
4. **For GST e-invoices, is the IRP-signed QR already in the pipeline?** If so, our ledger is supplementary, not authoritative (Decision 5).
5. **What is Redis's `maxmemory-policy`, and is there an existing S3 bucket and lifecycle policy?** Both change the design and the cost.
6. **What does Django's CPU and latency profile look like at peak?** Not supplied, so none was invented; `CPUWeight` lets the kernel arbitrate without the number (Decision 6).

---

## 3. Capacity Planning & Math

Every number is either measured (cited to a file in this repo) or an arithmetic derivation shown in full. Anything else is labelled `ESTIMATE — unverified`. **All measurements come from a dev laptop under Docker with CPU limits, not an r6i.large** (§6).

### 3.1 The brief's numbers don't agree with each other

```
Peak demand  = 1,000 single/min + 10 bulk/min × 100          = 2,000 PDFs/min
Concurrency  = 2,000/min ÷ 60 = 33.3 PDFs/s × 2.5 s render   ≈ 83 renders at once
Memory       = 83 × 400 MB                                   ≈ 33 GB   (host: 16 GB, shared with Django)
Monthly load = 30,000 PDFs ÷ (assuming 22 days × 8 h × 60 = 10,560 business minutes) ≈ 2.84 PDFs/min
```

The stated peak is ~700× the average and would consume a month's volume in 15 minutes. Rendering it instantly is impossible on this host and unaffordable anyway, so **the design does not try**. The brief asks for a 5 s *start* on single downloads and "reasonable time" for bulk, which a queue satisfies under normal load. What a queue cannot do is keep 5 s during a *sustained* burst, and this document says so (§3.3).

### 3.2 What was measured

Single-render benchmarks (`docs/BENCHMARKS.md`) and whole-stack load tests (API, worker, Chromium, Postgres, storage; `docs/LOAD-TEST.md`):

| Document | CPU-seconds | Wall-clock | Memory per render |
|---|---|---|---|
| ~100-row invoice (513 KB, warm browser) | ~0.3–0.5 | ~0.1–0.5 s | 32–66 MB |
| ~750–1,000 rows | ~2–3 | ~2–3 s | up to ~400 MB |

So "2–3 s and 400 MB per PDF" is true for large documents, not typical ones. (An early capacity model built on that number as a hypothesis gave a far too pessimistic headline: `docs/DEAD-ENDS.md` A1.)

Whole-stack throughput (25-row documents, saturation sweep). Render-only figures overstate this ~2×, because request handling, bookkeeping and the queue cost about as much CPU as the render:

| CPU available | Throughput (PDFs/min) | p95 < 5 s holds up to |
|---|---|---|
| 2 vCPU | ~136–163 | ~60/min |
| 1 vCPU | ~70–78 | ~40/min |
| CPUWeight floor (Django saturating the host) | ~44 | ~20/min (p95 ≈ 3.3 s) |

Headroom against the 2.84/min average, at the worst case (the floor): 44 ÷ 2.84 ≈ **15×** on throughput, 20 ÷ 2.84 ≈ **7×** on the 5 s target. In steady state the system is nowhere near overload.

### 3.3 Where the 5-second target holds and where it breaks

| Regime | 5 s target |
|---|---|
| Normal load (~2.84/min) | **Met.** End to end (API → DB → storage → Chromium → response, warm): p50 372 ms, p95 573 ms (`docs/BENCHMARKS.md` §10). |
| Interactive request behind bulk work | **Met.** Interactive jobs run first; the wait is at most one in-flight render (non-preemptive): ~0.2–0.5 s typical, ~9 s behind a 4,000-row document, which is why large documents get their own lane (Decision 3). |
| **Sustained interactive burst** (1,000/min for minutes) | **Not met, and not achievable here.** At the stated peak the interactive median wait was 21 s (10 s burst) and 126 s (60 s burst). Rendering it live needs ≥8× this host's CPU (2,000/min × 0.5 CPU-s ÷ 60 ≈ 17 vCPU, render-only). The service answers `202` with an ETA instead of holding the connection. |

### 3.4 Burst duration dominates everything, and it is unspecified

Arrivals at 2,000/min for `T` minutes, then 2.84/min; `μ` is the sustained rate from §3.2:

```
backlog = (2,000 − μ) · T        drain = backlog ÷ (μ − 2.84)   (minutes)
Example, 10 s burst (T = 1/6 min) at the floor, μ = 44: backlog = 333 − 7.3 = 326; drain = 326 ÷ 41.2 = 7.9 min
```

| Burst | 2 vCPU: **measured** | 1 vCPU: modelled (μ = 70) | Floor: modelled (μ = 44) |
|---|---|---|---|
| 10 s | **91 s** (peak queue 343) | 4.8 min | 7.9 min |
| 60 s | **333 s ≈ 5.6 min** (peak queue 1,174) | 28.7 min | 47.5 min |
| 5 min | ≈ 24 min `ESTIMATE — unverified` (5,000-job cap ÷ 212/min) | 74 min | 121 min |

Reading it honestly:
- Only the 2 vCPU cells for 10 s and 60 s were measured. The rest are upper bounds that assume every arrival is accepted.
- In the measured 60 s burst, 7 of 10 bulk requests got `429` (bulk queue limit), so ~1,300 of 2,000 arrivals queued. Admission control (depth ≥ 50 answers `202` at once; bulk queue 500; hard cap 5,000) bounds the worst case instead of letting the queue grow forever.
- The service drained at 212–227/min but ran at 125–130/min during the burst. My first drain "prediction" matched the measurement only because it was circular (`docs/DEAD-ENDS.md` E12).

"Bursts are brief" is a working assumption to validate against real traffic, not a fact.

### 3.5 Memory and storage

Memory is not the binding constraint for typical documents: 32–66 MB per render and 100–145 MB per warm browser, inside a 3 GB cap for two workers. At 30,000 PDFs/month and 500 KB each: ~15 GB hot storage and ~18 GB egress (§8). The ceiling is $0.005/PDF; modelled cost is $0.00013/PDF, about 37× under it. CPU, not cost, is the binding constraint.

---

## 4. Design Decisions

![Architecture: components, communication, storage, queue and cache layers](assets/architecture-diagram.png)

*S3, Glacier and Redis are the designed production layers; the built system uses local disk behind the same storage interface and no Redis. Data flows: [single document](assets/single-doc-flow.png), [bulk request](assets/bulk-req-flow.png).*

### Decision 1: Snapshot at enqueue, render from the snapshot

*Constraint 4: the stale 87th PDF.*

**Alternatives considered:**
1. Workers read the ERP database at render time (the status quo, and the cause of the bug).
2. Lock all 100 records for the batch.
3. Optimistic versioning: re-check `updated_at` at render time and restart on change.
4. **Snapshot every document in one transaction at enqueue; workers never touch the ERP database again.**

**Chosen approach:** 4.

**Why:** The batch becomes a pure function of one immutable input, so document 1 and document 87 are consistent by construction, not by timing. Locking (2) holds ERP rows for a ~3-minute batch, which is worse than the bug. Re-checking (3) can livelock on a record that keeps changing. Snapshots also decouple the service from the ERP database and make retries and crash recovery safe (content-hash idempotency).

**Tradeoff accepted:** a PDF does not reflect edits made after "Generate" was clicked. For an invoice that is arguably correct, but it must be visible, so every PDF prints `Data as of <timestamp>`. Django pays the snapshot cost up front (A3), and the demo flags records edited since their last PDF as stale.

### Decision 2: Fan bulk requests out into per-document jobs on priority lanes

*The 5 s interactive target versus bulk throughput on two render slots.*

**Alternatives considered:**
1. One job per bulk request, looping over 100 documents.
2. Statically separate worker pools for interactive and bulk.
3. One FIFO queue.
4. **Per-document jobs on a shared pool, interactive lane first.**

**Chosen approach:** 4.

**Why:** FIFO (3) and looping (1) let a minutes-long bulk job block a 5-second request, and looping also makes retries all-or-nothing with no progress signal. Static pools (2) strand capacity: with two slots, reserving one halves bulk throughput and leaves it idle most of the time. Fan-out gives per-document retry, free progress counts, real partial success, and lets an interactive request take the next free slot.

**A correction:** I first claimed that bounding each job to ~2.5 s makes the 5 s target achievable. That ignores interactive requests queueing behind *each other*; scheduling cannot create capacity. The corrected claim: **5 s is a capacity property, not a scheduling one**. It holds while load stays below roughly 40–55% of whole-stack capacity (§3.2: 60/min of 136–163, 40 of 70–78, 20 of 44), and priority lanes are necessary but not sufficient.

**Tradeoff accepted:** more moving parts (per-request counters, lease expiry for stalled jobs), and bulk is not instant: 100 documents took 28 s in a quiet 2-CPU demo run and would take ~2.3 min at the CPUWeight floor (100 ÷ 44/min).

### Decision 3: Large documents get an exclusive lane, not chunked rendering

*Constraint 2: 500+ line items crash Puppeteer.*

**Alternatives considered:**
1. Raise container memory.
2. Cap line items and reject big documents.
3. A second, streaming PDF engine for big documents.
4. Chunk rows, render each chunk, merge with `pdf-lib` (my original choice).
5. **Run documents above a row threshold one at a time on an exclusive lane.**

**Chosen approach:** 5, revised from 4 after measuring.

**Why:** I planned chunking (4) because it makes peak memory a function of chunk size. Then the benchmarks showed the premise did not hold: one render at a time at a 3 GB cap completed **every size up to 6,000 rows**; failures appeared at 8,000+ rows, or with **two concurrent 4,000-row renders** (3 of 4 failed). The hazard is *concurrency of large renders*, not size alone. Chunking would also mean re-stamping page numbers, carrying subtotals and aligning batch edges to page breaks, roughly two days of work for a failure that barely occurs here. More memory (1) only moves the cliff, a hard cap alone (2) fails the biggest customers, and the brief mandates Puppeteer (3). Built: documents of ≥1,000 rows run exclusively (the other slot stays free for interactive work); above 3,000 rows the service rejects the document with a clear error.

**Tradeoff accepted:** oversized documents fail fast with a specific reason instead of rendering in parts. Chunking stays a stretch goal if a real template with images proves it necessary (`docs/DEAD-ENDS.md` A3).

### Decision 4: Signed downloads, Range-resumable, bulk output split into ≤25 MB parts

*Constraint 3: bulk downloads of 50+ PDFs fail midway.*

**Alternatives considered:**
1. Stream the ZIP through the API.
2. Put S3 behind CloudFront.
3. A custom resumable-transfer protocol.
4. **Presigned URLs straight to the client with HTTP Range, bundles split into ≤25 MB parts plus a manifest.**

**Chosen approach:** 4.

**Why:** Streaming (1) makes a 50 MB transfer all-or-nothing and turns the API into a bandwidth bottleneck, which is the reported failure moved one hop. A custom protocol (3) reinvents HTTP Range. CloudFront (2) is left open rather than decided: I first rejected it on unverified per-GB prices I recalled, which was itself a mistake. Presigned URLs give native resume, a dropped connection costs one part instead of the whole bundle, and the bytes never cross the shared instance. The demo shows this live: a download cut at 45% resumes with `Range: bytes=N-` and re-sends only the rest.

**Tradeoff accepted:** access control becomes time-limited tokens instead of per-request authorization, and edge caching is forgone.

### Decision 5: Hash-chain ledger and a public verify endpoint, not digital signatures

*Constraint 5: tamper-evident without overcomplicating.*

**Alternatives considered:**
1. A PAdES / DSC signature in every PDF.
2. Blockchain anchoring.
3. A visible watermark.
4. **SHA-256 of the final bytes in a hash-chained Postgres ledger, a footer QR to a public verify endpoint (S3 Object Lock for storage in production).**

**Chosen approach:** 4.

**Why:** The requirement is to prove a PDF was not modified after generation, and a hash does exactly that. Signatures (1) add key and certificate lifecycle for no extra guarantee against this threat. A `prev_hash` chain in Postgres (2) gives the same tamper evidence with infrastructure that exists. A watermark (3) deters but proves nothing. Anyone can check a file with `sha256sum`.

**Easy to get wrong:** the QR carries a verification URL, never the hash (that would change the bytes being hashed), and build order is strict: render → embed QR → hash the final bytes → append to the ledger. My first URL scheme used the document id, which does not exist until after rendering; it is keyed on the content hash instead (`docs/DEAD-ENDS.md` E8). The demo's *Tamper & verify* flips one byte and the service answers "Modified".

**Tradeoff accepted:** without a KMS-signed ledger root, the ledger proves integrity against *our own* record, not non-repudiation against TranZact. The upgrade path (KMS signature plus an RFC 3161 timestamp) is documented, not built. For statutory e-invoices the IRP's signed QR remains the legal source of truth.

### Decision 6: Co-residency with `CPUWeight`, not a hard CPU quota

*Constraint 1: integrate with the existing Django host, no new compute.*

**Alternatives considered:**
1. A separate render fleet or serverless rendering (both excluded by direction).
2. Co-resident and unbounded.
3. Co-resident with a hard quota such as `CPUQuota=75%`.
4. **Co-resident under `CPUWeight=20` (Django 100) plus a hard `MemoryMax`.**

**Chosen approach:** 4.

**Why:** Puppeteer saturates CPU, so unbounded (2) risks starving Django, which is worse than any PDF failure. A quota (3) protects Django but wastes capacity whenever Django is idle, and sizing it needs Django's utilisation, which I never measured. An earlier plan set `CPUQuota=75%` on an invented Django model; I removed it for having no measurement behind it (`docs/DEAD-ENDS.md`). With `CPUWeight` the kernel arbitrates in real time. In a contention test the CPU hog kept 107% of its solo speed while the renderer fell from 272 to 44/min (`docs/LOAD-TEST.md`): Django's side is protected and the PDF side pays. Memory cannot be time-shared, so `MemoryMax` stays hard.

**Tradeoff accepted:** PDF throughput varies with Django's load (44–163/min measured) instead of being constant, and there is no HA: if the instance goes down, the ERP and the PDF service go together (queued work survives in RDS).

**How the monolith integrates (built).** Django vendors one file, `clients/django/pdf_client.py`, and calls the service with a service token and one `Idempotency-Key` per user action. It reads the selected records plus each `updated_at` in one short `REPEATABLE READ` transaction and sends that snapshot. After a `429` it re-sends the *click-time* snapshot with the same key, so waiting never makes a PDF newer than the click. The demo ERP (`demo/`, live link in the README) exercises this end to end; it is a test harness, not the production integration.

---

## 5. AI Usage Log

This document and the work behind it were developed across several Claude Code sessions and two ChatGPT conversations.

Claude Code:
- https://claude.ai/code/session_01QgAppnZJTkgG2Xv6gZT2uL
- https://claude.ai/code/session_012BBv2s4SVg9v2c5jaMyHBK
- https://claude.ai/code/session_01RacT3t6UvScc4JsmtgGDGF
- https://claude.ai/code/session_01MggMaGxhdAUq87BZz2HGHV

ChatGPT:
- https://chatgpt.com/share/6ad4da61-8428-83ec-9c79-c2c0a7a59fce
- https://chatgpt.com/share/6ad4da9f-64e8-83ec-9ffb-1dbe7c91e56d

Where the AI was wrong and got corrected is in `docs/DEAD-ENDS.md` (see §6).

---

## 6. Weaknesses & Future Improvements

**Weakest part: burst behaviour.** It depends on an input the brief never gives, how long and how often "peak" lasts. A 10 s burst drained in 91 s (measured, 2 vCPU) and is modelled at up to ~8 min at the CPUWeight floor; a 5-minute burst is estimated at ~24 min to ~2 h (§3.4). The design ships the queue, admission control and an honest "not met during a sustained burst", and should record real burst shapes in production before anyone provisions for them.

**Second weakest: no real hardware.** Every measurement is from a dev laptop. If the real vCPU is ~2× slower, floor throughput roughly halves and the 5 s target is crossed in the worst corner (continuous Django saturation plus large documents). A rerun kit exists (`docs/RUN-ON-VM.md`) but was not executed, a deliberate time tradeoff; it should be the first thing re-run.

**Not measured:** Django's own latency under contention with a live renderer (`CPUWeight` throttling the renderer is confirmed; the neighbour's slowdown was not isolated); real templates with images and embedded fonts (all benchmarks use synthetic ones); the 8,000-row / 6 GB question (the run hit a Docker limit itself, `docs/DEAD-ENDS.md` C4).

**Not built:** the S3 adapter (local disk behind the same interface), 7-day bundle expiry (an S3 lifecycle rule), rate limiting on the public verify endpoints, the KMS-signed ledger root, chunked rendering.

**Dead ends kept visible** (`docs/DEAD-ENDS.md`, 25 entries): A1 (the `C = 2.0` CPU-s hypothesis had become the "7× headroom" headline; measurement said ~0.5), A3 (chunking planned on a claim that did not reproduce), E8 (QR keyed on an id that does not exist yet), E10 (the API held every request for the full wait under a deep queue), E11 (a killed worker orphaned its Chromium browsers), E12 (a circular "prediction"), E13 (a laptop sleep corrupted a load run; the harness now detects it).

**With two more days:** rerun on an r6i.large-class instance and replace every laptop number; measure real Django CPU instead of designing around its absence; add images and fonts to the templates and re-measure; load-test with a live Django process on the same box.

**At 10× load** (300,000 PDFs/month ≈ 28/min): that is ~36–40% of 1-vCPU capacity (70–78/min), fine; but 64% of the floor (44/min), and past the floor's p95 < 5 s limit (20/min). The trigger to move rendering off the shared instance is therefore *sustained Django load that keeps the PDF slice near its floor*, not a fixed PDF volume. The architecture does not change; the worker just moves to its own small instance.

---

## 7. One Thing the Problem Statement Didn't Mention

**The renderer is a browser executing semi-trusted content.** Templates interpolate customer-supplied text (vendor names, addresses, item descriptions, notes), and Chromium will fetch whatever that text points at:

```html
<img src="http://169.254.169.254/latest/meta-data/iam/security-credentials/">
<iframe src="file:///etc/passwd">
```

The result comes back as a downloadable PDF: SSRF and local-file disclosure with a built-in exfiltration channel, where the blast radius is cloud credentials, not just a bad PDF. The brief's own flow (customer JSON → HTML → real browser) walks into this without mentioning security.

Built and tested: templates auto-escape; request interception blocks **all** network access (a test confirms a hostile `<img>` pointed at a live local server is never fetched, and it was checked to fail with the block disabled); JavaScript is disabled. Designed, not built: no IAM role reachable from the renderer (IMDSv2 required), security-group egress blocking as defence in depth.

**Also worth a mention: reproducibility of archived documents.** GST records are kept ~8 years. If an auditor asks for invoice #4471 regenerated in 2033, it must match the archived copy byte for byte, or the ledger reports tampering nobody did. Built: Chromium and Puppeteer are pinned, PDF creation dates are fixed, and templates are versioned and recorded in the ledger (a shipped template version is never edited). Proposed: embed fonts in the template bundle, and render a synthetic canary document every few minutes and alert if its hash changes, which would catch a silent Chromium or image upgrade in minutes instead of at audit time.

---

## 8. Cost Estimation

**Scope:** one customer at 30,000 PDFs/month against the $150 ceiling (A1). EC2, RDS and Redis already exist for the ERP, so the primary model charges only *incremental* cost; two stricter treatments follow. Unit prices are ap-south-1 list prices as recorded during planning (`ESTIMATE`, not checked against a live bill).

| # | Line item | Quantity | Unit price | Monthly |
|---|---|---|---|---|
| 1 | Compute, queue, cache | existing EC2, RDS, Redis | — | $0.00 |
| 2 | RDS storage | ~1.2 GB (jobs + ledger, 8 years) | $0.115/GB-mo | $0.14 |
| 3 | S3 Standard, hot 30 days | 15 GB (30,000 × 500 KB) | $0.025/GB-mo | $0.38 |
| 4 | S3 PUT | 60,000 (PDFs + snapshots) | $0.005/1,000 | $0.30 |
| 5 | S3 GET | 66,000 (36,000 downloads + 30,000 snapshot reads) | $0.0004/1,000 | $0.03 |
| 6 | Glacier Deep Archive (monthly bundle) | year-1 average ~90 GB | ~$0.0018/GB-mo | $0.16 |
| 7 | Data transfer out | 18 GB (30,000 × 1.2 × 500 KB) | $0.1093/GB | $1.97 |
| 8 | NAT Gateway | avoided: S3 VPC gateway endpoint | — | $0.00 |
| 9 | CloudWatch | 100 MB logs × $0.50/GB + 10 alarms × $0.10 | | $1.05 |
| | **Total incremental** | | | **$4.02** (unrounded $4.019) |

That is ~₹335/month, **2.7% of the ₹12,500 ceiling**.

**If EC2 were allocated instead of excluded:**

| Treatment | Monthly | vs. ceiling |
|---|---|---|
| Incremental only (above) | $4.02 | 2.7% |
| + 25% of the instance (assumed reservation; instance ≈ $101/mo list) | $29.27 | 20% |
| + the entire instance | $105.02 | 70% |

A usage-based share is smaller still. At 2 vCPUs saturated, the stack sustained 136–163 PDFs/min: 120 CPU-s/min ÷ 136–163 = 0.74–0.88 CPU-s per PDF. At 30,000 PDFs that is ~22,000–26,500 CPU-s against 2 × 86,400 × 30 = 5,184,000 CPU-s per month, **~0.4–0.5%**, or ~$0.43–$0.51. The budget holds under every treatment.

**Sensitivity to PDF size** (100 KB–1 MB per the brief; storage, archive and egress scale linearly): $2.02 at 100 KB, $4.02 at 500 KB, $6.53 at 1 MB. **Growth:** the Glacier line is a year-1 average; archive grows ~15 GB/month, so by year 8 (~1.44 TB) it is ≈ $2.59/month (1,440 GB × $0.0018) and the total ≈ $6.45 (4.02 − 0.16 + 2.59), still ~4% of the ceiling.
