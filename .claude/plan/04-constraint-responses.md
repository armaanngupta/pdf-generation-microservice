> **SUPERSEDED IN PART.** The authoritative design is
> [`09-design-under-fixed-assumptions.md`](09-design-under-fixed-assumptions.md):
> single EC2 instance (r6i.large, 2 vCPU) co-resident with Django, no serverless,
> no additional compute. **HR-confirmed: the ₹12,500 ceiling AND the 30,000
> PDFs/month workload both refer to a SINGLE customer — never multiply the budget by
> a customer count.** Where this document disagrees with `09`, `09` wins. Retained
> as a record of the reasoning.

# 04 — Response to the Six Scenario Constraints

> The prompt says: *"Read these carefully — they affect your design."* These six are
> the actual exam. Each has a lazy answer that most submissions will give, and a
> correct answer. Both are recorded here so `APPROACH.md` can show the contrast.

---

## C1 — Existing infrastructure: Django monolith, single r6i.large, must not re-architect

**Lazy answer:** "We'll run the PDF service as a separate microservice." (True but
says nothing.)

**What the constraint actually forbids:** adding load to a 2-vCPU box that is already
serving the whole ERP, and requiring the monolith to change shape.

> **REVISED.** An earlier version of this section said *"Nothing renders on the
> Django box… the PDF service runs on its own fleet, period."* That is no longer the
> design: by direction, **no additional compute may be provisioned**, so the service
> is co-resident with Django on the existing r6i.large. The constraint is therefore
> not *"don't render here"* but *"render here without ever degrading the ERP."*

**Design response:**

1. **Rendering is co-resident but hard-bounded.** The service runs in a systemd
   slice with `CPUWeight=20` so Django (weight 100) preempts under contention while
   the renderer still uses idle CPU, and `MemoryMax=3G` so a runaway render is
   OOM-killed inside the slice and never touches Django. We deliberately use a
   *weight* rather than a hard CPU quota: we have no measurement of Django's
   utilisation, and the kernel arbitrates better than a guessed constant (`09` §D.2). This configuration is the single most load-bearing piece
   of the design — see `02` §F.
2. **The capacity consequence is published, not hidden.** The service sustains
   **~40-260 PDFs/min measured** for ~100-row documents (floor to 2 vCPU; `09` §B.7;
   the earlier "~20/min" was a hypothesis) against a
   long-run demand of ~2.84 PDFs/min — **~14× steady-state headroom at the floor**. The stated
   2,000 PDFs/min peak is an **arrival rate absorbed by the queue**, not a
   provisioning target (`09` §A.1). What degrades under a burst is **latency**, and
   we publish a tiered SLA rather than claiming a flat 5 s guarantee (`09` §B.5).
3. **Django's integration surface is one HTTP call.** No shared models, no shared
   ORM.
4. **The renderer never reads the ERP tables.** Django pushes a data snapshot; the
   renderer is a pure function of `(template_version, snapshot)`. This removes a
   coupling *and* solves C4.
5. **Reuse what exists where it is safe.** Queue and metadata go in a new schema on
   the existing RDS, with enqueue in the **same transaction** as the job row. The
   existing Redis is used **only** for ephemeral progress counters, where eviction is
   harmless — never as the durable queue (`05` F7).
6. **Django-side integration is a thin client library**, ~150 lines: build snapshot,
   POST, handle 200/202, render a progress component. A day of work for the monolith
   team, not a re-architecture.
7. **Downloads bypass the box entirely.** Presigned S3 URLs direct to the client. On
   a shared 2-vCPU instance, pushing 18 GB/month through nginx would compete with
   Django for CPU and network for no benefit.

**Trade-offs accepted:**

- **Throughput is capped at ~1 vCPU** and cannot be raised without violating the
  no-additional-compute constraint. Quantified in `09` §C.
- Snapshot payloads make requests larger (a 100-document bulk POST is ~2–5 MB) and
  push serialisation cost onto Django. Accepted, because the alternative — the
  renderer querying the ERP DB — is what caused the C4 bug.
- Co-residency means a PDF-service bug has a *blast radius that includes the ERP*.
  The cgroup bounds reduce that to CPU/memory starvation only; they do not eliminate
  it. This is the strongest argument for a separate instance, and it is recorded
  here as the cost of the directed constraint.

---

## C2 — Variable complexity: 500+ line items OOM Puppeteer mid-render

**Lazy answer:** "Increase the container memory" / "use a bigger instance." This does
not work: memory grows with DOM size, so it just moves the cliff.

**Design response — four layers:**

### 1. Diagnose before mitigating

A large share of "Chromium OOM in Docker" is not real memory pressure — it is
`/dev/shm` defaulting to **64 MB** in a container. Chromium uses shared memory for
its renderer surfaces and dies when it fills. `--disable-dev-shm-usage` redirects
that to `/tmp`.

**Phase 1 measures the OOM row-count threshold with and without this flag.** If the
threshold moves significantly, that is a finding: the stated "500+ rows crashes" may
be partly a misconfiguration, not a fundamental limit. Fixing a misdiagnosis is
worth more than engineering around it.

### 2. Pre-flight complexity scoring (route before you render)

At enqueue time, from the snapshot — no rendering needed:

```
score = line_items
      + 3 x image_count
      + 2 x nested_table_count
      + estimated_pages
```

| Score | Route |
|---|---|
| < 150 | normal lane, single-pass render |
| 150 – 600 | `render:heavy`, chunked render |
| > 600 | `render:heavy`, chunked + reduced per-worker concurrency |
| > hard cap | reject at API with a clear, actionable error |

The point: **we know a document is dangerous before we spend a render slot on it.**
Thresholds are set from the Phase 1 curve, not guessed.

### 3. Chunked rendering (the actual fix)

```
rows[0..499]
  -> batch into groups of ~100
  -> render each batch as its own PDF (repeated table header, running totals carried)
  -> pdf-lib merges the parts
  -> post-merge pass stamps "Page n of N" and the footer QR
```

Peak memory becomes a function of **batch size**, not total document size. A
10,000-row document uses the same peak RAM as a 100-row one; it just takes longer.
The OOM cliff is eliminated rather than pushed further out.

**This also serves latency, but not in the way first claimed.** Chunking does *not*
bound queue wait — scheduling cannot create capacity (`08` M3). What it does is
**compress service-time variance**: M/G/c waiting scales with `(1+CV^2)/2`, so mixing
30-second renders into a 2.5-second stream inflates p95 far beyond the mean. On a
2-slot system a 30 s render also consumes 50% of total capacity. One mechanism, two
real benefits — stated correctly.

**Known complications, to be solved honestly in Phase 3:**
- Page numbering is only knowable after merge -> two-pass stamping.
- Running subtotals must carry across chunk boundaries -> thread an accumulator.
- A page-break landing mid-row looks broken -> CSS `break-inside: avoid` on rows,
  and batch boundaries aligned to estimated page boundaries.

### 4. Graceful degradation on failure

Retry is not "try the same thing again":

| Attempt | Strategy |
|---|---|
| 1 | single-pass render |
| 2 | chunked render (smaller batches) |
| 3 | chunked + images downscaled/stripped, simplified template |
| 4 | **fail permanently** with a specific user-facing reason |

Plus: hard per-render timeout (kill, never hang), worker RSS watchdog that drains
and restarts, a zombie-Chromium reaper, and a circuit breaker so one poison document
cannot burn CPU indefinitely.

**Trade-off accepted:** chunked rendering is meaningfully more code and introduces
page-numbering/subtotal complexity. We accept it because "the PDF fails for our
largest customers" is the worst possible failure for an ERP — large documents belong
to the biggest accounts.

---

## C3 — Unreliable connectivity: 50+ PDF bulk downloads fail midway

**Lazy answer:** "Retry the download" / "add a retry button." This repeats the same
failure, and on a 2G connection it repeats it forever.

**Root cause:** a single 50 MB HTTP response streamed through the application server
is an all-or-nothing transfer. At 95% complete, a dropped connection costs 100%.

**Design response — seven layers, cheapest first:**

1. **Never stream bytes through the API.** PDFs go to S3; clients get presigned URLs
   and download directly. The API is never a bandwidth bottleneck or a failure point
   for large transfers.
2. **HTTP Range requests.** S3 supports them natively. Browsers, `curl -C -`, and
   download managers resume automatically. This single property is why we chose S3
   direct over streaming — and why CloudFront was unnecessary (`03` section H).
3. **Per-file availability.** Each PDF is downloadable the instant it renders. A
   100-document bulk is 100 small independent transfers, not one 50 MB cliff. The
   progress UI lists files as they complete.
4. **Split bundles.** Above ~25 MB, produce `part-1-of-4.zip` ... plus a
   `manifest.json`. A failed part costs one part, not the whole bundle.
5. **Resumable manifest.** The manifest lists every document, its hash, size and URL.
   The client diffs what it already has and offers *"download the remaining 13"*.
   Explicit resume, not implicit retry.
6. **Bundles persist 7 days.** Re-download never triggers re-render. Costs cents
   (`03` section H), saves a full job.
7. **Asynchronous delivery fallback.** For a user on a genuinely bad link, the
   correct product answer may be "we'll email/WhatsApp you the link" rather than
   holding a browser tab open for 20 minutes. This is the TranZact-appropriate
   answer and costs almost nothing to add.

**Bonus option worth offering:** for many SMB workflows a **single merged PDF** beats
a zip — one resumable file, viewable on a phone, no unzip step on mobile. We will
offer both and let the product decide.

**Trade-off accepted:** presigned URLs move access control to time-limited tokens
rather than per-request authorisation. Mitigated with short TTLs (15 min),
single-tenant-scoped keys, and audit logging of every presign.

---

## C4 — Data consistency: the stale 87th PDF

**This is the best question in the prompt and the one most answers will fumble.**

**Lazy answers:** "use transactions", "add caching", "lock the records", "generate
faster". None address it. Locking 100 rows for 3 minutes inside an ERP is actively
worse than the bug.

**Root cause:** the worker re-queried live ERP data *at render time*. Document #1 was
rendered at T+0 and document #87 at T+3min, so they saw different database states.
The batch had no single point of truth.

**Design response: snapshot-at-enqueue, render-from-snapshot.**

```python
# Django side, at the moment the user clicks "Generate"
with transaction.atomic():
    # One transaction, REPEATABLE READ: all 100 documents see one consistent view
    docs = Invoice.objects.filter(id__in=ids).select_related(...)
    snapshot = {
        "captured_at":     now(),                       # -> printed on the PDF
        "db_txid":         current_txid(),              # -> provenance
        "template_version": "invoice-gst@3.2.1",        # -> reproducibility
        "source_versions": {d.id: d.updated_at for d in docs},  # -> staleness detection
        "documents":       [serialize(d) for d in docs],
    }
```

Four properties follow:

1. **Workers never touch the ERP database.** Rendering is a pure function of
   `(template_version, snapshot)`. Document #1 and document #87 are byte-for-byte
   consistent because they read the same immutable input.
2. **The semantics become visible.** The PDF footer prints
   *"Data as of 12-Oct-2026 14:32:07 IST"*. The user can see what they are holding.
   The old bug was invisible — that is what made it a support ticket.
3. **Staleness is detectable after the fact.** We store `source_versions`. A Django
   `post_save` signal on Invoice can flag generated PDFs whose source has since
   changed as `superseded`, and prompt regeneration. The system knows when its own
   output has gone out of date.
4. **Idempotency comes free.** `content_hash = sha256(template_version +
   canonical_json(snapshot))`. Identical input returns the existing PDF — no render,
   no cost. On a 2-slot system every avoided render returns 4% of a minute's capacity.

**The product question underneath it.** The right semantics for an invoice is
point-in-time: a document represents the state when it was issued, and later edits
should produce a *new* document, not silently mutate the old one. The original bug
existed because nobody had decided this explicitly. We make it an explicit,
documented product decision rather than an emergent property of the code.

**Trade-off accepted:** the PDF will not reflect edits made after the click. That is
correct for invoices and must be *stated* to the user, which is why the "data as of"
footer is part of the design and not decoration. Also: Django pays serialisation cost
up front (assumption A3 — to be measured on real data; if a 100-document snapshot
takes >2s, we paginate the snapshot build).

---

## C5 — Tamper evidence, "without overcomplicating the architecture"

The prompt explicitly asks for restraint. The over-engineered answer (full PAdES
digital signatures with an HSM-backed DSC on every PDF) is a trap.

**Design response: a hash chain ledger + WORM storage. No PKI.**

```
1. Render the PDF, with a footer QR encoding only:  https://verify.tranzact.io/d/{doc_id}
2. sha256 = SHA-256(final PDF bytes)
3. INSERT into document_ledger:
     doc_id, sha256, byte_size, generated_at,
     template_version, renderer_version, snapshot_hash,
     prev_row_hash            <- chains to the previous row
4. Store in S3 under Object Lock, GOVERNANCE mode for v1 (COMPLIANCE is irreversible; `08` G9)
```

**Why each piece:**

- **The QR contains a URL, not the hash.** Embedding the hash inside the document
  would change the bytes being hashed — a circular dependency. A surprising number
  of designs get this wrong. Our order is: build -> embed URL QR -> hash the final
  bytes.
- **`prev_row_hash` makes the ledger a hash chain.** Altering one historical row
  invalidates every subsequent row. Tampering becomes detectable, not just
  discouraged.
- **Append-only database role.** The service's DB user holds `INSERT` on the ledger
  and no `UPDATE` or `DELETE`. Enforced by the database, not by code review.
- **S3 Object Lock (GOVERNANCE for v1; COMPLIANCE later).** COMPLIANCE mode means not
  even the root account can delete or overwrite before retention expires — the
  strongest WORM guarantee — but a wrong retention setting is unfixable, so v1 uses
  GOVERNANCE (`08` G9). The monthly archive object needs its own lock.
- **Verification is trivial and public.** Scan the QR, or `POST /v1/verify` with the
  file. We re-hash and compare against the ledger. Anyone can independently verify
  with `sha256sum` — no special tooling, no vendor lock-in.

**Documented escalation path (designed, not built):** sign the daily ledger root with
a KMS asymmetric key and anchor it with an RFC 3161 trusted timestamp. That closes
the remaining gap — today the hash proves *the file matches what we recorded*, but
TranZact itself could in principle have recorded something different. For the stated
requirement ("prove a PDF was not modified after generation") the ledger is
sufficient; the signing upgrade is a ~1-day change if compliance later needs
non-repudiation against TranZact itself. **Stating this limit honestly is the point.**

**Domain note that matters:** for statutory **GST e-invoices**, the authoritative
anti-tamper artifact is the **IRP's digitally signed QR code** returned at IRN
generation. Our ledger is supplementary — internal evidence of non-modification for
all document types, including the ones (quotations, POs, proformas) the IRP never
sees. Conflating the two would be a compliance error.

**Alternatives rejected:**

| Alternative | Why rejected |
|---|---|
| PAdES/DSC signature per PDF | Needs HSM or DSC token, per-cert cost, key lifecycle; delivers no more than a hash for *this* requirement |
| Blockchain anchoring | Cost and operational complexity wildly disproportionate; a hash chain in Postgres gives the same tamper-evidence property |
| Watermarking only | Visual deterrent, not cryptographic evidence |

**Trade-off accepted:** without the KMS signature, the ledger proves integrity
relative to our own record. We state this limitation explicitly rather than implying
stronger guarantees than we provide.

---

## C6 — Budget: under ₹12,500 (~$150)/month for ~30,000 PDFs/month

Fully worked in `09` §E. Summary of the position:

1. **Treatment of existing infrastructure, stated explicitly.** The EC2, RDS and
   Redis instances are **pre-existing** and run whether or not this service ships.
   Their cost is not attributable to the PDF service. Only *incremental* cost is
   charged. (Were the EC2 charged in full it would be ~$101/month — 67% of the
   ceiling on its own — which is exactly why the treatment must be stated.)
2. **Estimated incremental cost: $4.02/month** (list-price estimate, not a bill) —
   **2.7% of the ₹12,500 ceiling.** Range across the stated PDF-size band (100 KB –
   1 MB): **$2.02 – $6.53**. Under 5% of budget in every case (`09` §E).
3. **Compute is $0.00.** It runs on hardware already paid for. The queue is $0.00
   (Postgres on the existing RDS) and progress caching is $0.00 (existing Redis).
4. **The dominant line item is network egress** ($1.97 of $4.02 at S = 500 KB) —
   therefore optimising render speed saves no money at all. It buys throughput and
   latency, which on a 1-vCPU budget is what actually matters.
5. **Archive by monthly bundle, not per object** (`08` M6): transitioning 30,000
   individual objects to Glacier costs ~$1.50/month in lifecycle requests while
   saving ~$0.34/month in storage — 4.4x more than it saves.
6. **No CloudFront** — but as an *open question*, not a settled decision (`08` M9).
   The rates must be verified before the final table ships.

**The budget is not the binding constraint — CPU is.** And the $145 of headroom
**cannot be converted into capacity**: it does not buy the 67 vCPUs the stated peak
needs (~$183–757/month), and the no-additional-compute direction forbids buying any.
This is the central honest finding, worked in `09` §C.

**Trade-off accepted:** the headroom is real but unspendable on the one thing that
would help. We use a fraction of it deliberately — 7-day bundle retention so
flaky-connection users re-download without re-rendering, 7-day snapshot retention
for replay, WORM archival for compliance — and we report the remainder as unused
rather than inventing work for it.

---

## C7 — The thing the problem statement did not mention (APPROACH.md section 7)

Most submissions will answer "monitoring" or "logging". Two sharper candidates; we
lead with the first and mention the second.

### Primary: the renderer is a browser executing semi-trusted content

PDF templates interpolate **customer-supplied strings** — vendor names, addresses,
item descriptions, terms. Chromium will faithfully resolve whatever it is told to:

```html
<!-- in an invoice "notes" field -->
<img src="http://169.254.169.254/latest/meta-data/iam/security-credentials/">
<iframe src="file:///etc/passwd">
<link rel="stylesheet" href="http://internal-admin.vpc.local/">
```

The rendered output is then **downloaded by the attacker as a PDF**. This is SSRF and
local-file disclosure with a built-in, authenticated exfiltration channel. It is a
well-known class of bug in HTML-to-PDF services and the prompt does not mention
security at all.

**Mitigations:**
- Auto-escaping templates (Handlebars `{{ }}`, never `{{{ }}}`) and strict input
  validation — necessary but not sufficient.
- **Request interception with an allowlist**: block everything except the template's
  own bundled assets. No external fetches at all.
- Block `file://`, `data:` in resource positions, and link-local `169.254.169.254`.
- **IMDSv2 required + no IAM role reachable from the renderer's network namespace.**
  The worker gets S3 credentials by a path Chromium cannot reach.
- Renderer egress blocked at the security-group level — defence in depth, because the
  application-layer allowlist will eventually have a bug.
- JavaScript disabled in templates unless a template explicitly needs it.

This matters because the blast radius is cloud credentials, and because the
assignment's own framing (user data -> HTML -> browser) walks straight into it.

### Secondary: reproducibility of archived documents

GST records are retained ~8 years. If an auditor asks us to regenerate invoice #4471
in 2033, the output must match the archived copy. That requires:

- **Pinned Chromium version** — a Chrome upgrade changes font metrics and line
  breaking, which changes pagination, which changes the bytes.
- **Fonts embedded in the template bundle**, never relied upon from the base image.
- **Immutable, versioned templates** — `invoice-gst@3.2.1` is recorded in the
  snapshot and the ledger.
- **Snapshots retained** long enough to replay.

Without this, "regenerate the document" silently produces a *different* document,
and the tamper-evidence ledger from C5 then reports a mismatch on a file nobody
tampered with. The two features are coupled, and nobody plans for it until it fires.

**Cheap detection:** a synthetic canary renders a fixed reference document every 5
minutes and alerts if the output hash changes. A silent Chromium upgrade or a font
change in the base image is caught in minutes instead of at audit time.
