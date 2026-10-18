> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 01 — Requirements, Ambiguities & Assumption Register

## A. Stated requirements (as given)

| # | Requirement | Type |
|---|---|---|
| R1 | HTTP + JSON payloads for POs and invoices, from the Django monolith | Functional |
| R2 | Single document generation | Functional |
| R3 | Bulk generation, up to 100 PDFs per request | Functional |
| R4 | Render via **Puppeteer** from HTML templates | Constraint (mandated tech) |
| R5 | Download as single file, or zip for bulk | Functional |
| R6 | Handle concurrent requests efficiently | NFR |
| R7 | ~1000 single req/min peak; 5–10 bulk req/min | Load |
| R8 | 2–3s and ~400MB per PDF | **Claim — to verify** |
| R9 | PDFs 100KB–1MB | **Claim — to verify** |
| R10 | Bulk must report progress | UX |
| R11 | PDFs may need archiving for compliance | NFR |
| R12 | Single download starts within **5s** | SLA |
| R13 | Bulk gives status updates, completes in "reasonable time" | SLA (soft) |

R8 and R9 are flagged as *claims* deliberately. They are the inputs to every
capacity calculation, so Phase 1 exists to verify them.

---

## B. The three ambiguities that actually matter

### Ambiguity A — the load figures and the budget are mutually impossible (as literally read)

Taken at face value:

```
1000 single PDFs/min × 2.5 s/PDF = 2500 CPU-seconds of work per 60 s
                                 = ~42 concurrent renders sustained
Puppeteer render is CPU-bound    ≈ 1 render per vCPU
                                 => ~42 vCPUs sustained
~42 vCPUs on-demand              ≈ $250–400/month, minimum
```

But the budget is **$150/month for a customer doing 30,000 PDFs/month**, and:

```
30,000 PDFs/month ÷ (22 working days × 8 h × 60 min) ≈ 2.8 PDFs/min average
```

At 1000/min you would consume that customer's entire monthly volume in **30 minutes**.
The two figures describe systems that differ by ~350×.

**RESOLVED BY HR — no longer an assumption.** HR has confirmed that **both** the
₹12,500 (~$150)/month budget **and** the 30,000 PDFs/month workload refer to **a
single customer**.

Binding consequences:

- The budget is a **hard ceiling on cost attributable to serving the reference
  customer**. It is *not* a platform-wide cap.
- **The budget must not be multiplied by an assumed customer count.** An earlier
  version of this document derived "~350 tenants × $150 = $52,500/month" and used
  that to justify a large fleet. **That reasoning is void** and must not be
  reintroduced anywhere in the plan.
- **30,000 PDFs/month must not be reinterpreted as a platform-wide total.**
- The peak figures (1,000 single + 5–10 bulk req/min) remain a **mandatory capacity
  requirement**, stated without a customer qualifier. They are to be designed
  against as given, using the **upper** bulk bound (10 × 100).

**The tension this creates is real and is not resolved by reinterpretation:**

```
Peak demand   = 1,000 + (10 x 100) = 2,000 PDFs/min = 33.33 PDFs/s   [F]
Monthly volume= 30,000 PDFs/month for that customer                   [F]
Budget        = $150/month for that customer                          [F]
Compute       = ONE existing r6i.large, shared with Django            [F, directed]
```

These four facts cannot all be satisfied simultaneously. The shortfall is quantified
in `09` §B–§C: **67–83× on CPU**, and **independently** 1.2–5× on budget. The correct
engineering response is to state the conflict and propose requirement changes — not
to adjust the reading of the numbers until they fit. See `09` §C.2–§C.3.

**Derived design target (per customer):**

```
$150 / 30,000 PDFs = $0.005 per PDF  (Rs 0.42 per PDF)
```

Modelled actual: **$4.02/month = $0.00013/PDF** (`09` §E, estimate) — ~37x under the ceiling.
The budget is comfortable; **CPU is the binding constraint, not cost.**

This becomes a first-class engineering metric. We will export it as a live
Prometheus gauge (`pdf_cost_per_document_usd`) so the budget constraint is
observable, not aspirational.

> **If this assumption is wrong** and $150 really is the total platform cap, the
> service cannot serve 1000 req/min and the correct engineering answer is to say so
> and negotiate the SLA. `APPROACH.md` will state both readings and the consequence
> of each — which is what you would actually do at work.

### Ambiguity B — "start within 5 seconds" vs. deep queuing

The queue is what makes the budget work (it smooths a spiky arrival curve onto a
small fleet). But a queue is also what breaks a 5s interactive SLA, because a single
request can land behind a 100-PDF bulk job.

**Resolution:** priority lanes + *small units of work*. A bulk request is fanned out
into 100 independent queue items, never one 4-minute item. Worst case, an interactive
request waits for one in-flight render (~2.5s) to finish — which fits inside 5s.
See `02-architecture.md` §Queue design. This is also *why* chunked rendering matters
for latency, not just for memory.

### Ambiguity C — "start" vs. "complete"

R12 says downloads must **start** within 5s. We treat this as: *the PDF byte stream
begins reaching the user within 5s of their click*, i.e. render + upload + presign
must complete inside ~4s to leave headroom. We do not get to count "we returned a
job ID in 200ms" as having started the download. Interpreting it the lenient way
would be a cheat and we flag the interpretation explicitly.

---

## C. Assumption register

Every assumption gets an ID so `APPROACH.md` can cite it.

| ID | Assumption | Risk if wrong | How we'd de-risk |
|---|---|---|---|
| A1 | ~~1000/min is platform-wide; 30k/mo and $150 are per-tenant~~ **VOID — HR confirmed budget and volume are per single customer; do not multiply by customer count** | — | Resolved |
| A2 | Region is `ap-south-1` (Mumbai) — Indian SMB customers, data residency | Pricing ±10% | Confirm; also check if DPDP Act residency applies |
| A3 | Django can produce a 100-document snapshot in one transaction within ~2s | Bulk enqueue latency | Measure on real data; paginate the snapshot if not |
| A4 | PDFs are downloaded ~1.2× on average (some re-downloads) | Egress cost | Instrument actual download counts |
| A5 | Compliance retention is 8 years (GST s.36 r/w rules: 72 months from annual-return due date, rounded up) | Archive storage cost | Confirm with compliance team |
| A6 | Templates are controlled by TranZact, not user-authored | Security model changes completely | Confirm. If users author HTML, we need a much stronger sandbox. |
| A7 | The existing Redis is configured `allkeys-lru` (it's described as a *cache*) | **Silent job loss** | Verify `maxmemory-policy`. See `05-failure-modes.md` F7. |
| A8 | "Bulk up to 100" is a hard API cap, not a soft guideline | Fan-out sizing | Confirm; enforce it server-side regardless |
| A9 | No per-document legal digital signature (DSC) is required today | Tamper-evidence design | Confirm with compliance; see `04` §C5 |

---

## D. Questions we would actually ask before writing code

Ordered by how much they change the design:

1. ~~Is the ₹12,500 per-tenant or total platform infra?~~ **ANSWERED by HR: per single
   customer, for 30,000 PDFs/month.**
1b. **How long and how often is "peak"?** Unspecified, and it is now the single most
   important unknown in the plan — drain time scales linearly with it (`09` §B.6).
2. **What is the `maxmemory-policy` on the existing Redis?** (A7 — if `allkeys-lru`,
   using it as a job queue silently drops jobs under memory pressure)
3. **Who authors the HTML templates — us, or customers?** (A6 — decides whether the
   renderer is a trusted or hostile execution environment)
4. **Should a regenerated invoice reflect edits made after the original generation,
   or the data as of generation time?** (This is a *product/legal* question, not a
   technical one, and the "87th PDF" bug is a symptom of nobody having answered it.)
5. **For GST e-invoices, is the IRP-signed QR already in the pipeline?** If so, our
   tamper-evidence layer is supplementary, not authoritative. (A9)
6. **What is the real p99 line-item count?** The prompt says "5 to 500+". The shape
   of that distribution decides whether chunked rendering is the common path or the
   exception.
7. **Is there an existing S3 bucket + lifecycle policy for ERP documents?** Reusing
   it changes the cost model and the compliance story.
