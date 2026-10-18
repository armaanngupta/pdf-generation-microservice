> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 07 — Decision Log

Format matches the required `APPROACH.md` section 4 (*alternatives / chosen / why /
trade-off*), so these lift straight into the submission. The prompt asks for a
minimum of three; we have eight. The top four are the ones to lead with.

---

## D1 — Snapshot-at-enqueue, render-from-snapshot

*Addresses Constraint 4 (the stale 87th PDF).*

**Alternatives considered**
1. Workers query the ERP database at render time — *the status quo, and the cause of the bug*
2. Lock all 100 records for the duration of the batch
3. Optimistic versioning: re-check `updated_at` at render and restart on change
4. Snapshot all documents in one transaction at enqueue; render from the snapshot

**Chosen:** 4.

**Why:** It makes the batch a pure function of one immutable input, so document #1
and document #87 are consistent by construction rather than by timing. (2) holds ERP
locks for ~3 minutes, which is worse for the business than the original bug. (3)
can livelock on an actively edited record and makes completion time unbounded. (4)
also removes the PDF service's coupling to the ERP database entirely, and yields
content-hash idempotency for free — which makes crash-recovery and retry safe (D7).

**Trade-off accepted:** the PDF will not reflect edits made after the user clicked
Generate. For an invoice this is *correct* semantics, but it must be visible, not
hidden — hence the mandatory `Data as of <timestamp>` footer. Django also pays
snapshot-serialisation cost up front (assumption A3, to be measured).

---

## D2 — Fan out bulk into N independent jobs on shared priority lanes

*Addresses the interactive SLA vs. batch throughput tension.*

**Alternatives considered**
1. One queue job per bulk request that loops over 100 documents
2. Separate, statically-partitioned worker pools for interactive and bulk
3. One FIFO queue for everything
4. Fan out into N independent jobs; priority lanes on a **shared** pool

**Chosen:** 4.

**Why:** (3) lets a 4-minute bulk job block a 5-second SLA. (1) has the same problem
plus all-or-nothing retries and no natural progress signal. (2) strands capacity —
with only 2 render slots total, statically reserving one for interactive would halve
bulk throughput while leaving the reserved slot idle 94% of the time. (4) gives
per-document retry, free progress counting, genuine partial success, and lets a
waiting interactive request take the next freed slot.

> **CORRECTED.** This decision previously argued that bounding work units at ~3 s
> made the 5 s SLA achievable, because *"an interactive request waits at most one
> in-flight render."* That reasoning was wrong (`08` M3): it addressed low-priority
> interference while ignoring **self-queueing** — interactive requests queueing
> behind each other. Scheduling cannot create capacity.
>
> **The 5 s SLA is a capacity property, not a scheduling one.** It holds while
> `ρ ≤ ~0.7`, i.e. up to ~70%% of the effective service rate — ~14 PDFs/min
> conservative, ~34 when the host is quiet (`09` §B.5). Above that it fails
> regardless of queue ordering. Priority lanes remain **necessary but not
> sufficient**.

**Trade-off accepted:** more moving parts (parent/child job state, counters, a
completion sweeper for stalled children — `05` F16). And the honest consequence of
only 2 slots: **100 documents take ~125 s minimum**, ~3.5–4.2 min with interactive
traffic interleaved. We publish that number rather than implying parallel speed-up.

**What chunking (D3) actually buys the SLA:** not a wait-time bound, but **reduced
service-time variance**. M/G/c waiting scales with `(1+CV²)/2`, so mixing 30-second
renders into a 2.5-second stream inflates p95 far beyond what the mean suggests.
Chunking compresses that distribution. That is a different and defensible argument
from the one originally made here.

---

## D3 — Chunked rendering for high-complexity documents

*Addresses Constraint 2 (OOM at 500+ line items).*

**Alternatives considered**
1. Raise container memory
2. Cap line items and reject large documents
3. Swap Puppeteer for a streaming engine (wkhtmltopdf, WeasyPrint) on big documents
4. Render in row batches and merge with `pdf-lib`

**Chosen:** 4, with (1) as a cheap first step and a complexity pre-scorer to route.

**Why:** (1) only moves the cliff — memory scales with DOM size. (2) fails exactly
the biggest customers, which for an ERP is the worst possible failure. (3) means two
rendering engines, two sets of CSS bugs, and two visual outputs for the same
template — and the prompt mandates Puppeteer. (4) makes peak memory a function of
*batch size*, not document size, so the cliff disappears rather than moving. On a
2-slot system it also stops one large document consuming 50% of total capacity, and
compresses the service-time variance that drives p95 (see D2).

**Trade-off accepted:** meaningfully more code, and three genuine complications —
page numbering is only knowable after merge (two-pass stamping), running subtotals
must carry across batch boundaries, and batch edges must align to page breaks or the
output looks wrong. We also spend a little more total CPU than a single-pass render.

**Note:** before building any of this, Phase 1 tests whether `--disable-dev-shm-usage`
alone moves the OOM threshold. Some of the stated "500+ rows crashes" may be a
container misconfiguration rather than a memory limit, and diagnosing that correctly
is worth more than engineering around it.

---

## D4 — Direct-to-S3 presigned downloads with Range resume; no CDN

*Addresses Constraint 3 (unreliable connectivity) and Constraint 6 (cost).*

**Alternatives considered**
1. Stream the zip through the API
2. S3 behind CloudFront
3. Chunked transfer with a custom resumable protocol and a client SDK
4. Presigned S3 URLs direct to client, Range-resumable, split bundles + manifest

**Chosen:** 4.

**Why:** (1) makes a 50 MB transfer all-or-nothing and turns the API into a bandwidth
bottleneck — it *is* the reported failure. (3) reinvents a thing HTTP already does.
(2) is **deferred as an open question, not settled** (`08` M9). The original
reasoning here — that CloudFront India (~$0.17/GB) is ~55% dearer than S3 direct
egress (~$0.109/GB) at a ~0% cache hit rate — used **recalled, unverified rates**,
ignored that S3-origin-to-CloudFront transfer is free, omitted CloudFront request
charges, and overlooked a genuine benefit at 0% cache hit: **edge TLS/TCP
termination measurably improves throughput and resume behaviour on poor links**,
which is precisely our stated user profile. Rates must be verified before this is
called either way. (4) gets native resume and per-file availability regardless, so
it is correct independent of how the CDN question resolves.

**Trade-off accepted:** presigned URLs move access control to time-limited tokens
rather than per-request authorisation (mitigated: short TTLs, tenant-scoped keys,
audit logging of every presign), and we forgo edge caching should the access pattern
ever change — at which point this decision should be revisited.

---

## D5 — Postgres `SKIP LOCKED` queue, not Redis and not SQS

> **REVISED.** This decision previously chose a dedicated Redis running BullMQ. That
> required provisioning a new component (~$25/month, 17% of the ceiling) and is
> excluded by the no-additional-infrastructure direction.

**Alternatives considered**
1. Reuse the existing ERP Redis cache instance with BullMQ
2. A new dedicated Redis with `noeviction`
3. Amazon SQS (~$0.06/month at this volume)
4. **Postgres `SELECT … FOR UPDATE SKIP LOCKED` on the existing RDS**

**Chosen:** 4.

**Why:** (1) is unsafe — `maxmemory-policy` is **per-instance**, so we cannot give
our keyspace `noeviction` without changing the monolith's cache policy. Waiting-list
eviction loses jobs **silently** (`08` M8). (2) is excluded by direction and costs
17% of the budget ceiling. (3) is genuinely viable and nearly free, but it is a
second durable store that must be reconciled against Postgres. (4) needs **no new
service at all**, and — decisively — **the enqueue happens in the same transaction
as the job row**, which closes the crash window identified in `08` G3 where a
snapshot exists but no job does. One store, one transaction, no reconciliation
sweeper.

**Trade-off accepted:** polling overhead instead of a blocking pop, and queue write
load lands on the monolith's database. Quantified: ~30,000 inserts/month (~1/min
average, ~33/s at peak) — negligible for a db.r6i.large. We also give up BullMQ's
built-in priorities and rate limiting and implement them ourselves, which is perhaps
150 lines against a `lane` column and a partial index.

Redis is still used — for **ephemeral progress counters only**, where eviction is
harmless because the value is recomputable from Postgres.

---

## D6 — Hash-chain ledger + S3 Object Lock, not digital signatures

*Addresses Constraint 5 (tamper evidence), which explicitly asks for restraint.*

**Alternatives considered**
1. PAdES/DSC digital signature embedded in every PDF
2. Blockchain anchoring
3. Visible watermark only
4. SHA-256 of final bytes in an append-only hash-chained ledger + WORM storage + a
   public verify endpoint

**Chosen:** 4.

**Why:** the requirement is *"prove a PDF was not modified after generation"*, and a
hash does exactly that. (1) needs an HSM or DSC token, per-certificate cost and key
lifecycle management for no additional guarantee against *this* threat. (2) is
disproportionate — a `prev_row_hash` chain in Postgres gives the same
tamper-evidence property. (3) is a deterrent, not evidence. (4) is verifiable by
anyone with `sha256sum`, with no vendor tooling.

**Design detail that is easy to get wrong:** the footer QR encodes a verification
**URL only, never the hash** — embedding the hash would change the bytes being
hashed. Order is: build -> embed QR -> hash final bytes -> append to ledger.

**Trade-off accepted:** without a KMS signature over the ledger root, the ledger
proves integrity relative to *our own* record — it does not provide non-repudiation
against TranZact itself. We state this limit explicitly and document the ~1-day
upgrade path (KMS asymmetric signature + RFC 3161 timestamp) rather than implying a
stronger guarantee than we deliver. Separately: for statutory GST e-invoices the
IRP's signed QR remains the legal source of truth; ours is supplementary.

---

## D7 — Co-residency with weight-based CPU sharing and a hard memory cap

> **REPLACES** the previous "Spot instances for render workers" decision (void: no
> additional compute may be provisioned), and **revises** the `CPUQuota=75%` variant
> that followed it. That quota was justified by an **unmeasured model of Django CPU
> contention**; we have no measurement of Django's utilisation and no stated ERP
> latency SLO, so it should not have driven the design (`09` §D.2).

**Alternatives considered**
1. Separate EC2 fleet (Spot or on-demand) — **excluded by direction**
2. Lambda / serverless — **excluded by direction**
3. Co-resident, unbounded (just run the workers next to Django)
4. Co-resident with a **hard CPU quota** (the previous choice)
5. **Co-resident with `CPUWeight` proportional sharing + a hard `MemoryMax`**

**Chosen:** 5.

**Why:** (3) is how this goes wrong in production — Puppeteer is CPU-saturating and
a 500-row render can spike memory several-fold, so unbounded co-residency lets the
PDF service take the ERP down, which is strictly worse than any PDF-side failure.
(4) protects the ERP but **wastes capacity**: a hard quota throttles the renderer
even when Django is idle, and picking the quota number requires an estimate of
Django's utilisation that **we do not have**. (5) gets the protection without the
guess — the kernel shares CPU proportionally using real-time information, Django
preempts whenever it needs CPU, and the renderer uses whatever is otherwise idle:

```ini
CPUWeight=20    # proportional share: Django preempts, PDF uses idle CPU
MemoryMax=3G    # hard cap - memory is not time-shareable
TasksMax=512    # bounds Chromium process explosion
```

**Trade-off accepted — and it is a large one:**

- **Throughput varies with Django's load** (~20/min conservative, ~60/min when the
  host is quiet) rather than being a fixed number. We accept variable PDF throughput
  in exchange for a predictable ERP — and publish it as a measured range.
- **A sustained interactive burst cannot meet the 5 s target** (`09` §B.5). Bounded,
  stated, and not closable within the constraints.
- **No HA.** Losing the instance loses the ERP and the PDF service together. Queue
  state survives in RDS so in-flight work resumes, but there is no failover.
- **Shared blast radius.** cgroups confine CPU and memory, not every failure class.

**Why we accept it anyway:** the reference workload (30,000 PDFs/month ≈ 2.84
PDFs/min) sits at ~14% utilisation of the conservative service rate, and the 5 s SLA
holds to ~14 PDFs/min — **5× headroom** on the load the system actually serves. The constraint only bites at the stated peak, and
`09` §C shows that peak is unreachable within the budget under *any* architecture.
The honest response is a published two-tier SLA plus admission control, not a
design that pretends otherwise.

---

## D8 — `?wait=ms` sync-with-async-fallback for single documents

**Alternatives considered**
1. Always synchronous — block the HTTP request until the PDF exists
2. Always asynchronous — return 202, client polls
3. WebSocket for everything
4. Bounded wait, falling back to 202

**Chosen:** 4.

**Why:** (1) couples API availability to render capacity and will time out on slow
documents. (2) is correct but adds a polling round trip to the ~95% of requests that
finish in under 3.5 s — on an interactive click, that latency is user-visible for no
reason. (4) gives a single round trip in the common case and degrades gracefully in
the tail. It is the pattern Stripe and S3 Batch use, for the same reason.

**Trade-off accepted:** holding an HTTP connection for up to 3.5 s consumes a
connection slot, so the API needs enough concurrency headroom and a timeout shorter
than any upstream proxy's. Two response shapes (200 and 202) also mean the Django
client must handle both — which is why we ship the client as a small library rather
than leaving it to each call site.
