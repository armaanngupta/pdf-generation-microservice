# Approach Document

## 1. Initial Understanding

> Before using any AI tools or doing research, what was your initial read of this
> problem? What did you think the hard parts were?

[To be written by me, from memory of my actual first read — deliberately not
reconstructed after the fact, per `CLAUDE.md`'s rule against retro-fitting a clean
narrative.]

---

## 2. Assumptions & Clarifying Questions

### Assumptions made

| ID | Assumption | Risk if wrong |
|---|---|---|
| A1 | The ₹12,500 (~$150)/month budget and the 30,000 PDFs/month workload both refer to **one single customer**, not the platform. HR confirmed this. | If it were platform-wide, every per-customer cost and headroom figure would change. Nothing in this document multiplies either number by a customer count. |
| A2 | Region is `ap-south-1` (Mumbai) — Indian SMB customers, data residency | Pricing shifts ~10% |
| A3 | Django can serialise a 100-document snapshot in one short read transaction in ~1-2 s | Bulk-enqueue latency grows; may need to paginate the snapshot. **Measured since (demo ERP, Django + local Postgres, `REPEATABLE READ`):** a snapshot of 100 documents / 3,329 rows took 58 ms; single documents of 11 / 600 rows took 15 / 21 ms. Network latency to RDS is not included, so the assumption holds with a wide margin but is not proven for the real deployment. |
| A4 | PDFs are downloaded ~1.2x on average (some re-downloads) | Egress cost estimate shifts |
| A5 | Compliance retention is 8 years (GST s.36 r/w rules) | Archive storage cost scales with retention |
| A6 | HTML templates are authored by TranZact, not by customers | If customers author templates, the renderer's security model (§7) needs to be far stricter |
| A7 | The existing Redis's `maxmemory-policy` is `allkeys-lru` (it is described as a cache) | If so, using it as a durable job queue would **silently drop jobs** under memory pressure — this is why the queue lives in Postgres instead (§4, Decision on queue tech) |
| A8 | "Bulk up to 100" is a hard API cap, enforced server-side regardless of what the client sends | Fan-out sizing assumptions break if violated |
| A9 | No per-document legal digital signature (DSC) is required today — the tamper-evidence ask is about integrity, not statutory e-signing | Changes the tamper-evidence design materially (§4, Decision on tamper evidence) |

### Questions I would ask before starting

1. **How long and how often is "peak"?** Not stated, and it is the largest unknown in the design: drain time scales linearly with burst duration (§3.4). A week of real request timestamps would settle it.
2. **What is the real distribution of line items?** The brief says "5 to 500+". Whether 500+ is common or rare decides whether large documents need their own lane or can be treated as an edge case (§4, Decision 3).
3. **Should a regenerated invoice show the data as of the original generation, or current data?** This is a product and legal question, not a technical one, and the "87th PDF" bug is a symptom of nobody having answered it (§4, Decision 1).
4. **For GST e-invoices, is the IRP-signed QR already part of the pipeline?** If so, the tamper-evidence ledger here is supplementary, not authoritative (§4, Decision 5, assumption A9).
5. **What is the `maxmemory-policy` on the existing Redis?** If it is `allkeys-lru`, using it as a job queue would silently drop jobs (assumption A7).
6. **Who authors the HTML templates, TranZact or customers?** It decides whether the renderer treats templates as trusted (assumption A6, §7).
7. **Is there an existing S3 bucket and lifecycle policy for ERP documents?** Reusing it changes both the cost model and the compliance story.
8. **What does Django's CPU and latency profile look like at peak?** Nothing was supplied, so none was invented: the design uses `CPUWeight` so the kernel arbitrates without needing the number (§4, Decision 6).


---

## 3. Capacity Planning & Math

**Every number below is either measured (cited to a benchmark file in this repo) or
an explicit arithmetic derivation. Anything not measured is labelled `[A]`
assumption, `[C]` calculated, or `[ESTIMATE — unverified]`, and is never presented
with false precision.**

### 3.1 The numbers don't agree with each other — stated up front

Taken literally, four facts given in the brief cannot all be true simultaneously:

```
Peak demand    = 1,000 single/min + (10 bulk/min x 100) = 2,000 PDFs/min   [F]
Monthly volume = 30,000 PDFs/month, for that same customer                 [F]
Budget         = $150/month, for that same customer                       [F]
Compute        = ONE existing r6i.large (2 vCPU), shared with Django       [F, directed]
```

30,000 PDFs/month works out to ~2.84 PDFs/min averaged over business hours — but the
stated peak of 2,000/min would burn an entire month's volume in under a minute. A
system provisioned to render the full peak with zero queueing needs:

```
concurrency = 2,000/min = 33.3 PDFs/s x 2.5s render = ~83 concurrent renders   [C]
memory      = 83 x 400 MB                            = ~33 GB                  [C]
            => needs ~67-83 vCPU and 2x this host's RAM — not just over
               budget, but physically impossible on a shared 2-vCPU box
```

**This is not something the design tries to satisfy.** Nothing in the brief
requires every arriving PDF to start rendering immediately — it asks for a 5s
*start* on single downloads and "reasonable time" on bulk, both of which a
**queue** can satisfy under normal load (the condition that holds almost all the
time). The honest response to an impossible instantaneous-peak requirement is a
queue-buffered service plus a stated, bounded limitation during a *sustained*
burst — not a bigger fleet. The budget math below shows why: a zero-queue design
would also cost $183-757/month against a $150 ceiling, independently of the CPU
problem.

### 3.2 What was actually measured

Phase 1 benchmarked the renderer in isolation (Docker, dev laptop, pinned
Chromium); Phase 5 load-tested the whole stack (API + worker + Chromium + Postgres
+ storage) under a CPU-limited container standing in for the shared host. **Every
figure below is from a dev laptop, not the real r6i.large** — the design explicitly
carries this caveat rather than hiding it (see §6).

| Document | CPU-seconds (`C`) | Wall-clock (`W`) |
|---|---|---|
| ~100-row invoice (513 KB, warm browser) | ~0.3-0.5 | ~0.1-0.5 s |
| ~750-1000 rows | ~2-3 | ~2-3 s (matches the brief's stated 2-3s, but only at this size) |

The brief's "2-3s / 400MB per PDF" claim is **correct for large documents, not
typical ones** — the typical case is ~5-6x cheaper than assumed. This matters
because the original capacity model (before Phase 1) was built on the brief's
number as a hypothesis and produced a far more pessimistic headline than the
measured system actually supports. (Full story in §6 and `docs/DEAD-ENDS.md` A1 —
a deliberate example of catching and correcting an unverified number before it
shipped as a conclusion.)

**Whole-stack throughput** (`docs/LOAD-TEST.md`, 25-row documents, saturation
sweep):

| Condition | Throughput (PDFs/min) | p95 < 5s holds to |
|---|---|---|
| 2 vCPU available | ~136-163 | ~60/min |
| 1 vCPU available | ~70-78 | ~40/min |
| CPUWeight floor (Django saturating the host) | ~44 | ~20/min (p95 ≈ 3.3s) |

Render-only figures (Phase 1) overstate whole-stack capacity by about 2x — request
handling, bookkeeping and the queue cost roughly as much CPU as the render itself.

**Headroom against the actual reference workload** (2.84 PDFs/min, business
hours):

```
At the CPUWeight floor (worst case — Django fully saturating the host):
  throughput headroom   = 44 / 2.84  = ~15x    [measured]
  p95-latency headroom  = 20 / 2.84  = ~7x     [measured]
```

**The system is comfortably stable against the load it actually serves.** It is
not close to overload in steady state, at any measured operating point.

### 3.3 Where the 5-second target actually breaks

| Regime | Condition | 5s target |
|---|---|---|
| Normal load | 2.84 PDFs/min, any CPU availability | ✅ met, wide margin. Measured end to end (API → DB → storage → Chromium → response, warm, 25/100-row documents): p50 372 ms, p95 573 ms (`docs/BENCHMARKS.md` §10). Whole stack under load: p95 < 5 s up to ~20/min even at the CPUWeight floor (`docs/LOAD-TEST.md`) |
| Bulk backlog, interactive prioritised | Queue full of bulk work | ✅/⚠️ interactive waits for at most one in-flight render (non-preemptive): ~0.2-0.5s typical, up to ~9s behind a 4,000-row document — this is *why* large documents get an exclusive lane (§4) |
| **Sustained interactive burst** | 1,000 singles/min for minutes, not seconds | ❌ **not met, and not achievable on this host.** Closing it needs ~8x this host's CPU — over budget and excluded by the single-instance constraint. We degrade to async-with-ETA and say so, rather than claim a guarantee we cannot keep |

### 3.4 Burst duration dominates everything, and it's unspecified

The brief gives a peak *rate* but never its duration. Model: arrivals at 2,000
PDFs/min for `T` minutes, then back to 2.84/min. With sustained service rate `μ`:

```
backlog = 2,000·T − μ·T          (PDFs still queued when the burst ends)
drain   = backlog / (μ − 2.84)   (minutes; arrivals continue at 2.84/min)
```

`μ` is the measured whole-stack sustained rate (§3.2): ~44/min at the CPUWeight
floor, ~70/min at 1 vCPU (lowest measured; range 70-78). Worked example, 10 s burst
(`T` = 1/6 min) at the floor: backlog = 333 − 7.3 = 326; drain = 326 / 41.2 = 7.9 min.

| Burst | 2 vCPU: **measured** | 1 vCPU: modelled (μ = 70) | Floor: modelled (μ = 44) |
|---|---|---|---|
| 10 s | **91 s** (peak queue 343) | 4.8 min | 7.9 min |
| 60 s | **333 s ≈ 5.6 min** (peak queue 1,174) | 28.7 min | 47.5 min |
| 5 min | ≈ 24 min **ESTIMATE — unverified**: the 5,000-job cap fills, ÷ 212/min | 74 min (5,000 ÷ 67.2) | 121 min (5,000 ÷ 41.2) |

How to read this table honestly:
- Only the 2 vCPU column for 10 s and 60 s was measured (`docs/LOAD-TEST.md` §4). The rest is the formula above, so treat it as an upper-bound estimate: it assumes every arrival is accepted up to the cap.
- In the measured 60 s burst, 7 of the 10 bulk requests were answered `429` (bulk queue limit), so only ~1,300 of the 2,000 arrivals queued. The queue absorbed what it could and pushed back on the rest.
- The measured drain came in *faster* than a prediction from the burst-window rate (566 s predicted, 333 s measured) because the service ran at 212-227/min while draining versus 125-130/min during the burst (most likely because request handling and polling stop once arrivals do; that was not isolated). An earlier "prediction" matched the measurement only because it was circular (`docs/DEAD-ENDS.md` E12).
- The 5 min row is capped by admission control (5,000 jobs hard limit, 500 for bulk). Past the cap, new requests get `429 Retry-After` rather than an unbounded queue.

**This is the single most load-bearing unknown in the whole design.** "Bursts are
brief" is a working assumption requiring validation against real traffic, not an
established fact.

### 3.5 Memory and storage

- Memory is **not** the binding constraint for typical documents: ~35-65 MB per
  render, ~100-145 MB per warm browser, well inside a 3 GB cgroup cap for two
  workers. It becomes relevant only for large documents (§4, large-document
  decision).
- Storage/egress at 30,000 PDFs/month, 500 KB average: ~15 GB hot S3 storage, ~18
  GB egress. Full line items in §8.

### 3.6 Cost-per-document, as a design target

```
$150 / 30,000 PDFs = $0.005/PDF (₹0.42/PDF)   <- the ceiling
Modelled actual:      $0.00013/PDF            <- ~37x under ceiling (§8)
```

CPU — not cost — is the binding constraint on this design. Full breakdown in §8.

---

## 4. Design Decisions

![Architecture: components, communication, storage, queue and cache layers](assets/architecture-diagram.png)

*Components and how they communicate. S3, Glacier and Redis are the designed
production layers; the built system uses local disk behind the same storage
interface and no Redis (§6, "Not built").* Data flow for the two request types:
[single document](assets/single-doc-flow.png) and [bulk request](assets/bulk-req-flow.png).


### Decision 1: Snapshot-at-enqueue, render-from-snapshot

*Addresses Constraint 4 — the stale 87th PDF.*

**Alternatives considered:**
1. Workers query the ERP database at render time (the status quo — and the cause of the reported bug)
2. Lock all 100 records for the batch's duration
3. Optimistic versioning: re-check `updated_at` at render time, restart on change
4. **Snapshot every document in one transaction at enqueue; workers render only from the snapshot, never touch the ERP DB again**

**Chosen approach:** 4.

**Why:** It makes the batch a pure function of one immutable input, so document #1
and document #87 are consistent by construction, not by timing. Locking (2) holds
ERP rows for the full ~3-minute batch, which is worse for the business than the
original bug. Optimistic re-check (3) can livelock on an actively-edited record and
makes completion time unbounded. Snapshotting also decouples the PDF service from
the ERP database entirely and gives content-hash idempotency for free, which makes
crash-recovery and retries safe.

**Tradeoff accepted:** the PDF will not reflect edits made after the user clicks
"Generate." For an invoice, this is arguably *correct* semantics — but it must be
visible, not hidden, so every PDF prints a mandatory `Data as of <timestamp>`
footer. Django also pays a snapshot-serialisation cost up front (assumption A3).

---

### Decision 2: Fan out bulk requests into independent jobs on priority lanes — and a correction mid-design

*Addresses the tension between the 5s interactive SLA and bulk throughput on a
2-slot worker pool.*

**Alternatives considered:**
1. One queue job per bulk request, looping over 100 documents internally
2. Separate, statically-partitioned worker pools for interactive vs. bulk
3. One FIFO queue for everything
4. **Fan out into N independent per-document jobs; priority lanes on a shared pool**

**Chosen approach:** 4.

**Why:** FIFO (3) lets a 4-minute bulk job block a 5-second interactive request.
Looping (1) has the same problem plus all-or-nothing retries and no natural
progress signal. Static partitioning (2) strands capacity — with only 2 render
slots total, reserving one for interactive halves bulk throughput while leaving
that slot idle most of the time. Fan-out (4) gives per-document retry, free
progress counting, genuine partial success, and lets a waiting interactive request
take the next freed slot regardless of which lane it came from.

**Where this decision was wrong the first time, and the correction:** the initial
version of this reasoning claimed that bounding work units at ~2.5s made the 5s SLA
achievable "because an interactive request waits at most one in-flight render."
That's true for *bulk interference*, but it ignored **self-queueing** — interactive
requests queueing behind each other during an interactive burst. Scheduling cannot
create capacity it doesn't have. The corrected claim: **the 5s SLA is a capacity
property, not a scheduling one** — it holds while utilisation stays under ~30-40%
of the service rate (measured p95, §3.3), and priority lanes are *necessary but not
sufficient*. This was caught by re-deriving the queueing math, not by a human
flagging it first — see `docs/DEAD-ENDS.md` for the fuller audit trail.

**Tradeoff accepted:** more moving parts (parent/child job state, per-batch
counters, a sweeper for stalled children). And an honest consequence of only 2
render slots: 100 documents take **~23s-2.5 min** at measured throughput (worse
in the slow-CPU corner, ~5 min) — published as a range, not implied as instant.

---

### Decision 3: Large documents get an exclusive lane, not chunked rendering — reversed after measuring

*Addresses Constraint 2 — "500+ line items crash Puppeteer with OOM."*

**Alternatives considered:**
1. Raise container memory
2. Cap line items and reject large documents outright
3. Swap Puppeteer for a streaming HTML-to-PDF engine on big documents only
4. **Chunk rows into batches, render each batch, merge with `pdf-lib`**
5. **(after measurement) Route documents above a size threshold to an exclusive lane — one large render at a time — instead of building chunking**

**Chosen approach:** originally 4; **revised to 5 after benchmarking.**

**Why the original choice, then why it changed:** Raising memory (1) only moves
the cliff — memory scales with DOM size. Capping line items (2) fails exactly the
biggest customers, which for an ERP is the worst failure to pick. A second engine
(3) means two CSS rendering paths for the same template, and the brief mandates
Puppeteer. Chunked rendering (4) looked right on paper: it makes peak memory a
function of batch size, not document size.

**Then Phase 1 measured it, and the premise didn't hold:** the "500+ rows OOMs"
claim did not reproduce. One render at a time, at a 3 GB memory cap, every
document size up to **6,000 rows completed**; failures appeared only at 8,000+
rows (single render) or with **two concurrent 4,000-row renders**. The actual
hazard is *concurrency of large renders*, not document size in isolation — a much
narrower problem than the brief implied. Building chunking (page-number
re-stamping across batch boundaries, running subtotals carried across batches,
batch edges aligned to page breaks) to solve a problem that mostly doesn't occur
on this hardware would have been the wrong ~2 days of work. The measured fix:
flag documents above a row threshold as `exclusive` (one runs at a time, the other
slot stays free for interactive work), with a hard row cap and chunking demoted to
a stretch goal only if a real template with images later proves it necessary.

**Tradeoff accepted:** the degradation ladder for genuinely oversized documents
is currently "fail fast with a specific reason" rather than "render in parts" —
less graceful, but it matches what was actually observed to break, and it avoids
~2 days of code for a failure mode that didn't reproduce. (This reversal is
deliberately kept visible — see `docs/DEAD-ENDS.md` A3 — because catching a
design decision built on an unverified claim is exactly the kind of thing worth
showing, not hiding.)

---

### Decision 4: Presigned S3 downloads, Range-resumable, split into ~25 MB parts — not streamed through the API

*Addresses Constraint 3 — unreliable connectivity causing bulk downloads to fail
midway.*

**Alternatives considered:**
1. Stream the zip through the API server
2. S3 behind CloudFront
3. A custom resumable transfer protocol with a client SDK
4. **Presigned S3 URLs direct to the client, Range-resumable, bundles split into ≤25 MB parts with a manifest**

**Chosen approach:** 4.

**Why:** Streaming through the API (1) makes a 50 MB transfer all-or-nothing and
turns the API into a bandwidth bottleneck — which *is* the reported failure, just
moved one hop. A custom protocol (3) reinvents what HTTP Range requests already
do. CloudFront (2) is left as an open question rather than a decision — an earlier
pass rejected it using recalled, unverified per-GB rates, which was itself a
mistake worth catching rather than carrying forward with false confidence. Direct
presigned URLs with Range support get native resume and per-file availability
regardless of how that question resolves, and bytes never traverse the shared
EC2 instance at all.

**Tradeoff accepted:** access control moves from per-request authorization to
time-limited presigned tokens (mitigated with short TTLs and audit logging of
every presign), and edge caching is forgone until the access pattern changes.

---

### Decision 5: Hash-chain ledger + WORM storage for tamper evidence — not digital signatures

*Addresses Constraint 5 — "tamper-evident, without overcomplicating the
architecture."*

**Alternatives considered:**
1. PAdES/DSC digital signature embedded in every PDF
2. Blockchain anchoring
3. A visible watermark only
4. **SHA-256 of final bytes, appended to a hash-chained ledger table, plus S3 Object Lock and a public verify endpoint**

**Chosen approach:** 4.

**Why:** the actual requirement is "prove a PDF was not modified after
generation" — a hash does exactly that. Digital signatures (1) need an HSM or DSC
token and per-certificate key lifecycle management for no additional guarantee
against *this specific threat*. Blockchain (2) is disproportionate — a
`prev_row_hash` chain in Postgres gives the same tamper-evidence property with
infrastructure that already exists. A watermark (3) is a deterrent, not evidence.
Hash-chaining (4) is independently verifiable by anyone with `sha256sum`, no
vendor tooling required.

**The detail that's easy to get wrong:** the footer QR encodes a *verification
URL*, never the hash itself — embedding the hash would change the bytes being
hashed. Build order is strict: build PDF → embed QR → hash final bytes → append to
ledger. (An earlier draft of the URL scheme put the *document id* in the QR; that
breaks because the id doesn't exist until the database row is inserted, which
happens *after* rendering. Caught while building, fixed by keying the URL on the
content hash instead — `docs/DEAD-ENDS.md` E8.)

**Tradeoff accepted:** without a KMS-signed ledger root, the ledger proves
integrity against *our own* record — not non-repudiation against TranZact itself.
Stated explicitly, with the upgrade path (KMS signature + RFC 3161 timestamp)
documented rather than implied as already covered. For statutory GST e-invoices,
the IRP's signed QR remains the legal source of truth; this ledger is
supplementary.

---

### Decision 6: Co-residency with proportional CPU weighting, not a hard CPU quota

*Addresses Constraint 1 — integrate with the existing Django host without
re-architecting it, and the budget constraint (no new compute).*

**Alternatives considered:**
1. A separate EC2 fleet for rendering — excluded by direction (no new compute)
2. Serverless / Lambda rendering — excluded by direction
3. Co-resident, unbounded — just run workers next to Django
4. Co-resident with a **hard CPU quota** (e.g. `CPUQuota=75%`)
5. **Co-resident with `CPUWeight` proportional sharing + a hard `MemoryMax`**

**Chosen approach:** 5.

**Why:** Unbounded co-residency (3) is how this goes wrong in production —
Puppeteer is CPU-saturating, and letting it starve Django is strictly worse than
any PDF-side failure. A hard quota (4) protects Django but **wastes capacity**: it
throttles the renderer even when Django is idle, and sizing the quota number
requires an estimate of Django's utilisation that was never actually measured. An
earlier version of this plan set `CPUQuota=75%` justified by an invented Django
contention model — that model was removed once it became clear it had no
measurement behind it (`docs/DEAD-ENDS.md`, `.claude/plan/08`). `CPUWeight`
removes the need to guess: the kernel arbitrates with real-time information,
Django preempts whenever it needs CPU, and the renderer uses whatever's otherwise
idle. `MemoryMax` stays a hard cap, because memory genuinely isn't
time-shareable.

**Tradeoff accepted — and it's a real one:** PDF throughput varies with Django's
load (measured ~44-163/min depending on contention) instead of being a fixed
number. Predictability of the ERP is valued over predictability of PDF
throughput, and throughput is published as a measured range rather than a
constant. There is also no HA: losing the instance loses the ERP and the PDF
service together (queue state survives in RDS, so in-flight work resumes once the
instance is back, but there is no failover).

### How the monolith integrates (built and demonstrated)

*Addresses Constraint 1 in practice, not only on paper.* Django needs no re-architecture:
it vendors one file, `clients/django/pdf_client.py` (no Django dependency), and calls
the service over HTTP with a service token and an `Idempotency-Key` per user action. In
one short `REPEATABLE READ` transaction it reads every selected record plus each
record's `updated_at`, and sends that snapshot with the request (Decision 1). Retries
after a `429` re-send the *click-time* snapshot with the same key, so a busy service
cannot make a PDF newer than the click. A demo ERP (`demo/`, mock data, 16 tests plus a
browser click-through) exercises this contract end to end: single and bulk generation,
progress, Range-resumed downloads, tamper verification, stale-PDF flags, and the stress
burst. It is a test harness, not the production integration.

---

## 5. AI Usage Log

[Public conversation links go here. This document and the underlying
architecture/capacity work were developed across several Claude Code sessions;
add share links for each before submission.]

- Planning & architecture sessions: `.claude/plan/00`-`09`
- Benchmark & load-test design/execution: `docs/BENCHMARKS.md`, `docs/LOAD-TEST.md`
- This document: [link]

---

## 6. Weaknesses & Future Improvements

**Weakest part of the design:** burst behaviour depends entirely on an input the
brief never specifies — how long and how often "peak" actually lasts. On measured
service times, a 10-second burst drained in 91 s (2 vCPU, measured) and is modelled at
up to ~8 min at the CPUWeight floor; a 5-minute burst is estimated at ~24 min (2 vCPU)
to ~2 h (floor), depending on how much CPU Django leaves available at the time (§3.4). Rather than provisioning for a peak nobody has measured,
the design ships the queue, instruments the actual burst shape in production, and
revisits with real data.

**Second-weakest, and worth stating plainly:** every number in this document that
isn't a formula is measured on a dev laptop under Docker, not on the real
r6i.large. A GCP rerun on an Ice-Lake-shaped VM was scoped (`docs/RUN-ON-VM.md`)
but not executed before submission — a deliberate time tradeoff, not an
oversight. The gap matters because this host's `C` (CPU-seconds per render)
directly sets every capacity and latency number in §3; if the real vCPU is ~2x
slower, the contention-floor throughput roughly halves and the single-document
p95 latency crosses 5s in the worst-case corner (continuous Django saturation +
large documents). This should be the first thing re-run before this design is
trusted at face value.

**Also not measured:** ERP (Django) latency impact under real contention with a
live renderer on the same box — the `CPUWeight` mechanism is confirmed to throttle
the renderer as designed, but the *neighbour's* slowdown was not cleanly isolated
in the load tests. Real document templates with images and embedded fonts (all
benchmarks use synthetic templates). The open 8,000-row/6GB memory-cap-vs-
intrinsic-limit question (the test run that would answer it hit a Docker/VM
resource limit itself, `docs/DEAD-ENDS.md` C4).

**Not built, and known:** S3 implementation (currently local-disk storage behind
the same interface); 7-day bundle expiry as an S3 lifecycle rule; rate limiting on
the public tamper-verification endpoints; the KMS-signed ledger root that would
make the ledger non-repudiable against TranZact itself, not just internally
consistent; chunked rendering for documents beyond the measured exclusive-lane
threshold (demoted to a stretch goal once the "500+ rows OOMs" claim didn't
reproduce at that threshold, see §4 Decision 3).

**Dead ends and corrections, kept visible.** The full list is `docs/DEAD-ENDS.md`
(A1-A6 wrong planning assumptions, C1-C6 measurement mistakes, E1-E13 build and test
mistakes). The ones that changed the design or the headline: A1 (the `C = 2.0` CPU-s
hypothesis had become the "7x headroom" headline; Phase 1 measured ~0.5), A3 (chunked
rendering built on a claim that did not reproduce), E8 (QR keyed on an id that does not
exist until after rendering), E10 (the API held every request for the full wait window
under a deep queue), E11 (a killed worker orphaned its Chromium browsers), E12 (a
"prediction" that matched only because it was circular), E13 (a laptop sleep corrupted
a load run; the harness now detects it).

**With two more days:** rerun Phase 1 on an r6i.large-class instance and replace
every laptop-caveated number; measure real Django CPU utilisation instead of
designing around its absence; add images/fonts to the templates and re-measure;
close the 8,000-row memory question; load-test the §3.3 latency predictions with a
live Django process on the same box, not a synthetic load generator standing in
for it.

**At 10x load** (300,000 PDFs/month ≈ 28 PDFs/min): fine when Django leaves ~1
vCPU free (measured μ ≈ 130/min, utilisation ≈ 22%), but exceeds the contention
floor (μ ≈ 40-44/min, utilisation ≈ 65-70%, p95 > 5s). **The trigger to move
rendering off the shared instance is "sustained Django load that keeps the PDF
slice near its floor," not a fixed PDF volume** — the single-instance constraint
is the binding limit, not the software. The architecture itself wouldn't change;
only its deployment target would (move the worker process to its own small
instance) — one configuration change, not a rewrite.

---

## 7. One Thing the Problem Statement Didn't Mention

**The renderer is a browser executing semi-trusted content.** PDF templates
interpolate customer-supplied strings — vendor names, addresses, item
descriptions, free-text terms. Chromium will faithfully resolve whatever it's
told to render:

```html
<!-- inside an invoice's "notes" field -->
<img src="http://169.254.169.254/latest/meta-data/iam/security-credentials/">
<iframe src="file:///etc/passwd">
<link rel="stylesheet" href="http://internal-admin.vpc.local/">
```

The result is then **handed back to the attacker as a downloadable PDF** — SSRF
and local-file disclosure with a built-in, authenticated exfiltration channel.
This is a well-documented bug class in HTML-to-PDF services, and the brief's own
framing (take customer JSON → interpolate into HTML → hand to a real browser)
walks straight into it without mentioning security once.

Mitigations: auto-escaping templates (never raw/unescaped interpolation) as a
necessary-but-not-sufficient first layer; request interception with an allowlist
that blocks everything except the template's own bundled assets, so there are no
external fetches at all; blocking `file://`, `data:` in resource positions, and
link-local `169.254.169.254` explicitly; **IMDSv2 required with no IAM role
reachable from the renderer's network namespace**, so the worker gets its S3
credentials by a path Chromium cannot reach even if every other layer fails;
egress blocked at the security-group level as defence in depth; JavaScript
disabled in templates unless one explicitly needs it. This matters because the
blast radius is cloud credentials, not just a malformed PDF.

**Worth a shorter mention:** reproducibility of archived documents. GST records
are retained ~8 years; if an auditor asks for invoice #4471 regenerated in 2033,
it must match the archived copy byte-for-byte or the tamper-evidence ledger (§4,
Decision 5) will report a mismatch on a file nobody actually tampered with. This
needs a pinned Chromium version, fonts embedded in the template bundle rather than
relied on from the base image, and immutable versioned templates recorded in the
ledger. A cheap detection mechanism: a synthetic canary document rendered every 5
minutes, alerting if its hash ever changes — catching a silent Chromium or base-
image upgrade in minutes instead of at audit time, years later.

---

## 8. Cost Estimation

**Scope:** cost attributable to serving **one customer** at 30,000 PDFs/month,
against the **$150/month** hard ceiling — not multiplied by any customer count
(A1, confirmed by HR).

**Accounting approach:** EC2, RDS and Redis are pre-existing — the ERP needs them
regardless of whether this service ships — so the primary model charges only
*incremental* cost. Because that flatters the result, two stricter treatments are
shown below it for robustness.

| # | Line item | Quantity | Unit price (ap-south-1, list) | Monthly |
|---|---|---|---|---|
| 1 | Compute | existing EC2, shared | — | $0.00 |
| 2 | Queue | Postgres on existing RDS | — | $0.00 |
| 3 | Progress cache | existing Redis (optional) | — | $0.00 |
| 4 | RDS incremental storage | ~1.2 GB (jobs + ledger, 8-yr retention) | $0.115/GB-mo | $0.14 |
| 5 | S3 Standard, hot 30d | 15 GB (30,000 × 500 KB) | $0.025/GB-mo | $0.38 |
| 6 | S3 PUT | ~60,000 (30,000 PDFs + 30,000 snapshots) | $0.005/1,000 | $0.30 |
| 7 | S3 GET | ~66,000 (36,000 downloads + 30,000 snapshot reads) | $0.0004/1,000 | $0.03 |
| 8 | Glacier Deep Archive (monthly bundle) | yr-1 avg ~90 GB | ~$0.0018/GB-mo | $0.16 |
| 9 | Data transfer out | 18 GB (30,000 × 1.2 downloads × 500 KB) | $0.1093/GB | $1.97 |
| 10 | NAT Gateway | avoided — S3 VPC Gateway Endpoint used instead | — | $0.00 |
| 11 | CloudWatch logs + alarms | 100 MB × $0.50/GB + 10 alarms × $0.10 | | $1.05 |
| | **Total incremental** | | | **$4.02** |

```
Ceiling           $150.00  (₹12,500)
Incremental cost    $4.02  (~₹335)      -> 2.7% of ceiling
```

Line items are rounded to the cent; the unrounded sum is $4.019.

**Robustness check — what if EC2 should be allocated, not excluded?**

| Treatment | Monthly | vs. ceiling |
|---|---|---|
| Incremental only (primary model above) | $4.02 | 2.7% ✅ |
| + EC2 at a 25% reservation (deliberately generous allocation) | $29.27 | 20% ✅ |
| + full EC2 charged (~$101/mo list price) | $105.02 | 70% ✅ |

The 25% figure is an assumed reservation, not measured usage. A usage-based
allocation can be derived from the whole-stack sweep (`docs/LOAD-TEST.md`): at 2 vCPUs,
saturated, the stack sustained 136-163 PDFs/min, i.e. 120 CPU-s/min ÷ 136-163 =
0.74-0.88 CPU-s per PDF. At 30,000 PDFs/month that is ~22,000-26,500 CPU-s, against an
instance budget of 2 vCPU × 86,400 s × 30 days = 5,184,000 CPU-s: **~0.4-0.5%**, so a
usage-based share of the ~$101 instance price is ~$0.43-$0.51. (An earlier draft said
1.2%; that figure came from the superseded `C = 2.0` CPU-s hypothesis, `docs/DEAD-ENDS.md`
A1.) The 25% bracket is used anyway, because it is the more conservative assumption.
**The budget conclusion holds under every treatment, including charging the entire
instance to this service alone.**

**Sensitivity to PDF size** (the brief states 100 KB-1 MB; storage, archive and
egress all scale linearly with it):

| PDF size | Monthly total |
|---|---|
| 100 KB | $2.02 |
| 500 KB (used above) | $4.02 |
| 1 MB | $6.53 |

Under 5% of the ceiling across the entire stated size range. All figures are
list-price estimates against documented AWS pricing, not a measured bill — flagged
as such rather than presented with false precision.

**Growth over the retention period:** the Glacier line is a year-1 average;
archive volume grows ~15 GB/month, so by year 8 (~1.44 TB archived) it reaches
≈$2.59/month at the same unit price (1,440 GB × $0.0018), moving the total to
≈$6.45/month (4.02 − 0.16 + 2.59) — still ~4% of the ceiling.
