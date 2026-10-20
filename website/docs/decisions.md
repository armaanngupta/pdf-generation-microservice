# Design decisions

The six decisions, each tied to the constraint it answers. The reasoning, rejected alternatives and
accepted tradeoffs are in the [full write-up](APPROACH.md#4-design-decisions); this page is the index.

| # | Constraint | Chosen | Main alternative rejected, and why |
|---|---|---|---|
| [1](APPROACH.md#decision-1-snapshot-at-enqueue-render-from-the-snapshot) | The stale "87th PDF" | **Snapshot at enqueue, render from the snapshot** | Locking all 100 records holds ERP rows for a ~3-minute batch, which is worse than the bug |
| [2](APPROACH.md#decision-2-fan-bulk-requests-out-into-per-document-jobs-on-priority-lanes) | 5 s interactive vs bulk throughput | **Per-document jobs on a shared pool, interactive lane first** | Static pools strand capacity; one FIFO queue lets a bulk job block a 5 s request |
| [3](APPROACH.md#decision-3-large-documents-get-an-exclusive-lane-not-chunked-rendering) | 500+ rows crash Puppeteer | **Large documents run one at a time on an exclusive lane** | Chunked rendering: the failure did not reproduce, and chunking costs ~2 days |
| [4](APPROACH.md#decision-4-signed-downloads-range-resumable-bulk-output-split-into-25-mb-parts) | Bulk downloads fail midway | **Presigned URLs with Range, bundles in ≤ 25 MB parts plus a manifest** | Streaming the ZIP through the API makes it all-or-nothing and the API the bandwidth bottleneck |
| [5](APPROACH.md#decision-5-hash-chain-ledger-and-a-public-verify-endpoint-not-digital-signatures) | Tamper-evident without over-building | **SHA-256 hash-chain ledger and a public verify endpoint** | PAdES/DSC signatures add key and certificate lifecycle for no extra guarantee against this threat |
| [6](APPROACH.md#decision-6-co-residency-with-cpuweight-not-a-hard-cpu-quota) | Share the existing Django host | **`CPUWeight=20` plus a hard `MemoryMax`** | A hard `CPUQuota` needs Django's utilisation, which was never measured |

## Decisions that changed after measuring

Two decisions were revised by evidence, and the history is kept rather than rewritten.

!!! example "Decision 3: chunking → exclusive lane"
    Chunked rendering was planned because the brief said 500+ rows crash Puppeteer. Phase 1 could
    not reproduce it up to 6,000 rows, one at a time. Only *concurrent* large renders failed, which an
    exclusive lane addresses far more cheaply.
    Evidence: [Benchmarks](docs/BENCHMARKS.md), dead end A3 in [Dead ends](docs/DEAD-ENDS.md).

!!! example "Decision 2: a claim corrected"
    The first claim was that bounding each job to ~2.5 s makes 5 s achievable. That ignores
    interactive requests queueing behind *each other*. Corrected: **5 s is a capacity property, not a
    scheduling one**; priority lanes are necessary but not sufficient.

## Rejected before building

Considered and set aside on cost or direction, with no code written:

- Lambda or a separate render fleet: excluded by the constraints.
- Dedicated Redis + BullMQ: excluded by cost and by shared-eviction risk, so the queue lives in Postgres.
- Kubernetes, service mesh, multi-region, event sourcing: not sized for one customer at 30,000 PDFs a month.
- PAdES signatures and blockchain anchoring: disproportionate to the integrity requirement.

## One risk the brief did not mention

The renderer is a browser executing semi-trusted content, so customer-supplied text can make
Chromium fetch `http://169.254.169.254/...` or `file:///etc/passwd` and return the result inside a
PDF. Built and tested: auto-escaping, **all network blocked** by request interception (checked to fail
with the block disabled), JavaScript off. See [Approach §7](APPROACH.md#7-one-thing-the-problem-statement-didnt-mention).
