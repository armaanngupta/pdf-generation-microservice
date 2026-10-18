> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 08 — Self-Audit & Corrections

Audit of docs `00`–`07` before the architecture is finalised. Evidence classes used
throughout:

- **[F]** Fact stated in the assignment
- **[A]** Assumption (ours, unverified)
- **[C]** Calculated from [F] and/or [A]
- **[H]** Unverified hypothesis requiring measurement

---

## Material errors found

### M1 — budget scope · **CLOSED BY HR CONFIRMATION**

> **This question is settled and must not be reopened.** HR has confirmed that the
> ₹12,500 (~$150)/month budget **and** the 30,000 PDFs/month workload both refer to
> **a single customer**.
>
> **Everything in this audit's original M1 — and in M4 below — is void**, including:
> - the "service-wide vs per-tenant" comparison table
> - the "~350 customers × $150 = $52,500 platform budget" derivation
> - the conclusion that a serverless architecture was indicated
> - the Scenario A / Scenario B cost models at the end of this document
>
> **Do not reintroduce any of it.** The governing design is `09`, under a hard
> EC2-only constraint with no serverless and no additional compute.
>
> **What was genuinely learned here and still stands:** the original doc `01`
> claimed its reading was *"the only"* self-consistent one. That word was
> unsupportable — the evidence did not establish uniqueness. The lesson is about
> overconfidence in an inference, and it is worth keeping in `APPROACH.md` as a
> documented reversal. The *inference itself* is now moot.
>
> **M2, M3, M5–M12 and G1–G10 are independent of budget scope and stand unchanged.**
> They are methodological corrections (concurrency vs vCPUs, queueing theory,
> Glacier transition economics, ElastiCache durability, presigned-URL semantics,
> and so on) and all carry forward into `09`.

---

### M2 — The sensitivity claim conflated concurrency with vCPUs, and the cost was fabricated

Doc `03` §C claimed *"a 1-second error in `R` moves the fleet by ~43 vCPUs ≈
$2,600/month."* Three compounding errors:

1. **Double-counting bulk at peak.** The 43 came from `(16.7 + 16.7) × 1s × 1.3`.
   But `03` §B had already argued — correctly — that bulk demands *average*, not
   instantaneous, capacity. Including bulk at peak contradicts my own model two
   paragraphs earlier.
2. **Concurrency ≠ vCPUs.** Little's Law gives *concurrent renders in flight*:
   `L = λ × W` (W = wall-clock). That sizes **memory and browser pool**. vCPU demand
   is a different quantity: `vCPU = λ × C` (C = **CPU-seconds consumed** per render).
   C ≤ W, because a render includes snapshot fetch, S3 upload and page setup that
   are not CPU-bound. I used W where C belongs.
3. **$2,600 had no derivation** and contradicted my own Spot decision (D7).

**Corrected sensitivity** — interactive stream only, λ = 16.7 PDFs/s:

```
Concurrency  = λ × W  = 16.7 × 2.5s = ~42 renders in flight   -> sizes MEMORY
vCPU demand  = λ × C  (C measured in Phase 1, NOT assumed = W)

+1 CPU-second per render  ->  +16.7 vCPUs of sustained demand
  at 100% utilisation, Spot $0.0125/vCPU-h : 16.7 × 730 × 0.0125 = $152/mo
  at 40%  utilisation, Spot                 :                      $381/mo
  at 40%  utilisation, on-demand c7g        :                    $1,173/mo
```

**Range: $150–$1,200/month, not $2,600.** The *qualitative* point survives (R is the
highest-leverage unmeasured input) but the number was off and the mechanism was
wrong.

### M3 — The 5-second SLA argument analysed the wrong queueing term

Doc `02` §A claimed: *"every unit of work is ≤3s, so an interactive request's
worst-case queue wait is one in-flight render; 2.5s wait + 2.5s render ≈ 5s."*

This addresses **low-priority interference** (bulk blocking interactive) and ignores
**self-queueing** (interactive requests queueing behind each other). Under load the
second term dominates.

```
M/M/c approximation, interactive only:
  λ = 16.7/s, μ = 1/2.5 = 0.4/s
  c = 42 servers -> ρ = 16.7/(42 × 0.4) = 0.994   <- effectively saturated
At ρ → 1, waiting time → infinity. Priority scheduling does not help;
every waiting job is the same priority.
```

Two further corrections in the same argument:

- With `c` servers busy, the residual wait for the *first* to free is roughly
  `E[S]/c`, not `E[S]`. For large c the blocking term is **smaller** than I claimed —
  I was conservative on the term that didn't matter and silent on the one that did.
- **Service-time variance was ignored.** M/G/c waiting scales with `(1+CV²)/2`. With
  500-row documents at 10–30s mixed into 2s documents, CV is large and queueing is
  far worse than the M/M model suggests.

**Corrected claim:** meeting the 5s SLA is primarily a **capacity** requirement
(`ρ_interactive ≤ ~0.7`), not a scheduling one. Priority lanes are *necessary but
not sufficient*. Chunking helps the SLA by **reducing service-time variance**, which
is a different and better argument than the one I made. The claim must be **proven
by measurement** (Phase 5), not asserted.

### M4 — ~~Under Reading 1, the 5s SLA and the $150 cap are in genuine conflict~~ · **VOID**

> Void per M1 (HR confirmation). This section analysed Lambda provisioned
> concurrency, which is excluded by the EC2-only constraint. **A different and
> still-live conflict exists** — the 5 s SLA versus the stated peak on 1 vCPU — but
> it is derived from first principles in `09` §B.5 and §C, not from anything here.
> The GST-filing load-shape observation (A10) survives only as an unvalidated
> hypothesis about *when* peaks occur (`09` §C.3 item 5).

Falls out of taking M1 seriously. Under the service-wide reading:

```
Always-on provisioned concurrency to avoid Lambda cold start (3-6s vs a 5s SLA):
  10 concurrent × 2 GB × 2,592,000 s/mo × $0.0000041667/GB-s = $216/month
  -> exceeds the entire $150 budget on one line item
```

**This is a requirement conflict, not an engineering failure**, and item 11 asks for
exactly such findings.

**Resolution that does work — scheduled pre-warming.** Indian ERP load is not
uniform: GSTR-1 filing is due the 11th of the following month, so invoice generation
spikes hard around month-end and filing deadlines.

```
Provisioned concurrency for 2 days/month only:
  10 × 2 GB × 172,800 s × $0.0000041667 = $14.40/month   -> fits comfortably
```

Outside those windows, cold starts are tolerable because the arrival rate is low
enough that few requests hit a cold container. **[A]** that the load is deadline-spiky
— to be confirmed with the product team, and it is now a top-3 clarifying question.

---

## Corrections to specific factual claims

### M5 — Presigned URL expiry during download (doc `05` F11 was wrong)

**[F]** S3 evaluates presigned-URL expiry at **request initiation**, not during the
transfer. An in-flight download completes even if the URL expires mid-stream.

The real failure is that a **resumed** transfer issues a *new* Range request, which
is then rejected. So the mitigation is about the resume path (client refreshes the
URL from the manifest on 403), not about the initial transfer. F11's description was
incorrect; the mitigation happened to be right for the wrong reason.

### M6 — Glacier Deep Archive transition cost exceeds the storage saving

Omitted entirely from the original storage model (now `03` §E), and it is larger
than several line items that were included.

```
Lifecycle transition requests: $0.05 per 1,000 objects
30,000 objects/month -> $1.50/month in transition requests

Storage saved: 15 GB × ($0.025 - $0.0022) = $0.34/month
```

**Transitioning small objects individually costs ~4.4× what it saves.** Plus Glacier
DA's 40 KB-per-object metadata overhead and 180-day minimum duration charge.

**Required change:** do not transition individual PDFs. Either (a) aggregate each
month's documents into a monthly archive bundle and transition **one** object, or
(b) keep documents in S3 Standard-IA, or (c) keep in Standard — the saving is small
enough that operational simplicity may win. Decide on the final numbers.

### M7 — AOF is the wrong durability mechanism on ElastiCache

Doc `02` §H and D5 specified "AOF persistence". **[F]** AWS ElastiCache supports AOF
only on limited node types and non-cluster mode, and explicitly recommends
**Multi-AZ with automatic failover** instead for durability.

**Required change:** specify Multi-AZ replication (+ daily snapshots) as the primary
durability mechanism, with `maxmemory-policy noeviction`. Self-managed Redis on EC2
keeps AOF as an option — note the trade-off rather than asserting AOF.

### M8 — The Redis eviction failure mode was described imprecisely

My claim: `allkeys-lru` evicts jobs *"silently, with no error anywhere."* Partly
right, partly wrong:

| Evicted key | Symptom |
|---|---|
| Job data hash, ID still in the waiting list | **Loud** — BullMQ raises "Missing key for job" |
| The waiting list / sorted set itself | **Silent** — jobs vanish with no error |
| `volatile-lru` instead | Lower risk (only TTL'd keys — BullMQ sets TTL on completed/failed), but still unsafe |

Both are disqualifying for a queue; the *silent* variant is the dangerous one. The
correction matters because a reader testing only the loud failure would wrongly
conclude the configuration is survivable.

### M9 — "CloudFront is wrong here" is unsupported, not correct

I asserted CloudFront India ≈ $0.17/GB vs S3 Mumbai egress ≈ $0.1093/GB and
concluded a ~55% penalty. Problems:

1. **Rates are recalled, not verified.** They must be checked against live AWS
   pricing before any conclusion ships.
2. **S3-origin-to-CloudFront transfer is free**, which I did not account for.
3. **CloudFront request charges** were omitted from both sides of the comparison.
4. **I ignored a real benefit at 0% cache hit:** edge TLS/TCP termination shortens
   the round trip for users distant from Mumbai, which measurably improves
   throughput and resume behaviour on poor links — precisely our stated user profile
   (Constraint 3).

**Verdict: uncertain.** Downgraded from a decision to an open comparison with a
defined method (see `03` revision).

### M10 — "Egress dominates compute" does not yet follow

The compute figure ($0.26/tenant) assumed **100% fleet utilisation** and ignored
peak provisioning. Corrected to $0.52–$1.60 (see below). Against egress of
$0.59–$3.93 — which depends on `S`, an unverified claim — the two ranges **overlap**.

**Verdict: unsupported.** Cannot be concluded until `C`, `S`, and the utilisation
factor `U` are measured.

### M11 — `--disable-dev-shm-usage` was over-credited

Doc `02` §F: *"may explain a meaningful share of the stated OOM."* **[H]**, stated
with more confidence than warranted. `/dev/shm` exhaustion and V8/renderer heap
exhaustion are distinct failure signatures. It is a cheap thing to test first, not a
likely fix. Treat **400 MB [F-stated]** as the working figure until measured.

### M12 — Chunking was chosen before cheaper alternatives were evaluated

D3 jumped to chunked rendering. **HTML/CSS optimisation was never evaluated** and may
be far cheaper: per-row DOM node count, `table-layout: fixed`, avoiding flex/grid
per row, avoiding per-row inline styles, `content-visibility: auto`, fewer font
variants. For a 500-row table, per-row node count is the dominant memory term.

**Required change:** Phase 1 must benchmark three mitigations head-to-head —
HTML optimisation, chunking, isolated per-document worker processes — before D3 is
finalised.

---

## Gaps found (omissions, not errors)

| ID | Gap | Impact |
|---|---|---|
| G1 | **Logging / metrics costs omitted** from the model | ~$0.10/tenant |
| G2 | **NAT Gateway** never mentioned | **$0 with an S3 VPC Gateway Endpoint; ~$0.84/tenant without.** Must be an explicit design requirement |
| G3 | **Failure between snapshot write and enqueue** unhandled | Silent job loss |
| G4 | **Transaction duration** for a 100-doc `REPEATABLE READ` snapshot unbounded | MVCC bloat, vacuum blocking on the monolith's DB |
| G5 | **Concurrent duplicate requests** racing on the same content hash | Double render; needs a unique constraint |
| G6 | **Spot interruption waste** unmodelled | ~5% of compute |
| G7 | **Peak duration never specified** in the assignment | Monthly volume varies ~100× |
| G8 | **Tamper threat model never written down** | Guarantees were claimed without a stated adversary |
| G9 | **Object Lock COMPLIANCE operational risk** not stated | A mistaken 8-year retention is unfixable even by root |
| G10 | **25 MB bundle size** picked arbitrarily | Should derive from a bandwidth/failure model |

---

## Corrected assumption register (supersedes `01` §C)

| ID | Assumption | Class | Status |
|---|---|---|---|
| A1' | Budget scope is ambiguous; **design against Reading 1 (service-wide)** as the tighter constraint | [A] | **Changed** — was "per-tenant is the only consistent reading" |
| A2 | Region `ap-south-1` | [A] | unchanged |
| A3' | Django 100-doc snapshot completes in <2s **and the transaction is bounded** | [A] | strengthened — now includes txn duration (G4) |
| A4 | Re-download factor 1.2× | [A] | unchanged, still unverified |
| A5 | ~8-year GST retention | [A] | unchanged |
| A6 | Templates authored by TranZact, not customers | [A] | unchanged |
| A7 | Existing Redis is `allkeys-lru` | [A] | unchanged — verify first |
| A8 | "Up to 100" is a hard cap | [A] | unchanged |
| A9 | No per-document DSC required | [A] | unchanged |
| **A10** | **Load is deadline-spiky (GST filing cycle), not uniform** | [A] | **NEW** — load-bearing for M4's pre-warming resolution |
| **A11** | **Peak duration** — unstated in the assignment | [F-gap] | **NEW** — must be asked |
| **A12** | **Bulk requests average well below the 100 cap** | [A] | **NEW** — I previously used 100 as the average |
| **A13** | **C (CPU-seconds/render) < W (wall-clock)**; ratio to be measured | [H] | **NEW** — the M2 correction |
| **A14** | **U (fleet utilisation) ≈ 0.25–0.40** under a 5s SLA | [A] | **NEW** — was implicitly 1.0 |

---

## Revised cost model · **SUPERSEDED — see `09` §E**

> The Scenario A (serverless) and Scenario B (350-tenant fleet) cost models that
> stood here are **void**: Scenario A assumes Lambda, which is excluded; Scenario B
> multiplies the budget across an invented customer count, which HR has explicitly
> ruled out.
>
> **The authoritative cost model is `09` §E:** a single customer, a single existing
> EC2 instance, **$4.02/month incremental** against a **$150** ceiling (range
> $2.02–$6.53 across the stated 100 KB–1 MB PDF-size band; corrected from $4.81 in the
> second audit — see the note under `09` §E).
>
> **The methodological corrections that produced those numbers do carry forward**
> and are applied in `09` §E — specifically M6 (Glacier transition economics),
> G1 (logging/metrics), G2 (NAT avoidance via S3 Gateway Endpoint), and the explicit
> statement of how pre-existing infrastructure cost is treated.

## Revised validation plan (supersedes parts of `06` Phase 1 and Phase 5)

### Benchmark matrix — Phase 1

Rows × concurrency, run in Docker at `--cpus=2 --memory=16g`:

- **Row counts:** 5, 25, 50, 100, 200, 350, 500, 750, 1000, 1500
- **Concurrency:** 1, 2, 4, 6, 8
- **Mitigation arms:** baseline | HTML-optimised | chunked | isolated worker process
- **shm arm:** `--disable-dev-shm-usage` on/off (test, do not assume — M11)
- **Arch arm:** x86_64 vs arm64

Metrics per cell — **wall time and CPU time are recorded separately** (the M2 fix):

| Metric | Why |
|---|---|
| Render wall time p50/p95/p99 (`W`) | sizes concurrency, feeds queueing model |
| **CPU-seconds consumed (`C`)** | **sizes vCPUs — the quantity I previously conflated with W** |
| Peak RSS **and p95 RSS** | sizes memory; distinguishes typical from tail |
| OOM rate (%) | validates or refutes the 400 MB / 500-row claim |
| Output correctness | page count, byte size, visual diff vs reference |
| PDF size (`S`) | feeds the egress model |

### Pass/fail criteria — Phase 5

| Test | Pass criterion |
|---|---|
| Sustained interactive at target rate | p95 end-to-end < 4s, p99 < 5s |
| **Mixed load: bulk + interactive concurrently** | **interactive p95 < 4s — this test decides M3** |
| Saturation sweep (ρ = 0.5→0.95) | identify the ρ at which p95 crosses 5s; **this sets the real capacity requirement** |
| High-variance mix (10% 500-row docs) | interactive p95 unchanged within 20% |
| Queue growth under 2× spike | depth recovers within 5 min; no job loss |
| Worker SIGKILL mid-bulk | ≤1 document lost; job completes |
| Redis `allkeys-lru` vs `noeviction` | demonstrate job loss in the former (M8: test **both** the silent and loud variants) |
| Snapshot consistency | document #1 and #100 byte-identical given unchanged input, with concurrent DB writes running |
| Resumable download | `curl -C -` resumes after interrupt at 60%; expired-URL refresh path works (M5) |
| Cost model | measured `C`, `S`, `U` substituted; recompute both scenarios |

### Requirements that may not be simultaneously satisfiable

1. **[Reading 1] 5s SLA + 1000 req/min peak + $150 total** — fails with always-on
   warm capacity; survives only via scheduled pre-warming (M4) **and** only if peak
   duration is short. If peak is sustained for hours, these three are **mutually
   unsatisfiable** and the correct engineering response is to say so and renegotiate
   the SLA.
2. **5s SLA + high fleet utilisation** — queueing theory forbids both. ρ ≤ ~0.7 is
   required, so utilisation is capped well below 1.0 by the SLA itself (M3, A14).
3. **Byte-reproducible archives + unpinned Chromium** — already noted in `04` C7;
   restated here as a hard either/or.

---

## Second audit (post-briefing) — errors found in `09` itself

Found by re-deriving `09`'s arithmetic from scratch. Fixed in `09` unless noted. Kept
here, not erased, because the corrections are part of the evidence trail.

| ID | Error in `09` | Correction |
|---|---|---|
| S1 | "5 s holds to ρ ≈ 0.7" was an Erlang-C **mean** (4.9 s at ρ = 0.7). p95 at ρ = 0.7 is ~12.7 s | p95 < 5 s needs ρ ≈ 0.3-0.4 (~14-19/min at μ = 48). Margin at normal load ≈ 5x, not 5-12x |
| S2 | "Up to 60/min" needs 2.5 workers; 2 workers at W = 2.5 s cap at 48/min | Quote 40-48/min when quiet |
| S3 | "20/min conservative" treated as a floor. `CPUWeight=20` vs 100 gives 20/120 of the CPU under full contention = ~0.33 vCPU = ~10/min | 20/min = planning figure, 10/min = floor. The 0.7 and 1.2 vCPU values are illustrative, not measured |
| S4 | "70% of μ = 20 → 14/min" scaled linearly; CPU starvation also lengthens W (2 workers on 0.7 vCPU ≈ 5.7 s per render, > 5 s with an empty queue) | Latency table valid only for uncontended W = 2.5 s; drop to 1 worker when Django is busy |
| S5 | Burst table: 5-min backlog 9,880 (should be 9,900); "worst-case wait ≈ drain time" (last arrival waits backlog/μ); table ignored the 5,000 admission cap | Fixed; cap bounds backlog and rejected requests are the cost |
| S6 | `content_hash` included `captured_at`, so it never matched | Hash excludes `captured_at`/`db_txid` |
| S7 | "Enqueue in the same transaction as the snapshot" — actually two transactions across an HTTP call | Closed by ordering (S3 PUT then INSERT) + idempotency key |
| S8 | Cost: CloudWatch $2.00 didn't follow from its inputs ($1.05); S3 PUTs undercounted (snapshot PUT per request); archive cost shown for year 1 only | Total $4.81 → $4.02; year-8 archive ≈ $2.59/mo; range $2.02-$6.53 |
| S9 | "25% EC2 allocation" presented without basis; actual CPU use ≈ 1.2% at C = 2.0 [H] | Labelled an assumed reservation |
| S10 | Stale: `05` MemoryMax 4G, `06` `--cpus=1` "quota", COMPLIANCE vs GOVERNANCE lock, `heavy` lane in `02`, `02` ρ≈0.06 / ÷24 ETA / "2.9%" | Aligned to `09` |
| S11 | `09` never said how a crashed worker's job is reclaimed, how ledger appends avoid forking, or what Django does on 429 | Specified in `09` §D.1, §D.3, §D.5 |
| S12 | Uniform-spread assumption hid the biggest sensitivity (30,000 in 3 days = 20.8/min) | Added to `09` §B.1 |

**Still open (cannot be fixed on paper):** `C` and `W` unmeasured; whether Chromium PDFs
are byte-reproducible (affects canary and regeneration claims); burst duration; peak
scope; whether volume clusters around filing deadlines. `01` §B still prints the void
"67-83x shortfall" text — it is superseded by `09` §A.1 and must not be lifted.
