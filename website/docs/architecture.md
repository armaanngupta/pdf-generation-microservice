---
hide:
  - toc
---

# Architecture

![Architecture: components, communication, storage, queue and cache layers](assets/architecture-diagram.png)
*Designed production layers: S3, Glacier and Redis. The built system uses local disk behind the
same `Storage` interface and no Redis. [Open full size](assets/architecture-diagram.png).*

## Components

| Component | Role | Code |
|---|---|---|
| **Django monolith** | Owns identity and data. Takes a consistent snapshot, calls the service with a service token and one `Idempotency-Key` per user action | [`clients/django/pdf_client.py`](repo:clients/django/pdf_client.py) |
| **PDF API** (Fastify) | Validates, applies admission control, stores the snapshot, enqueues, answers with a download URL or a job id | [`src/api`](repo:src/api), [`src/service/submit.ts`](repo:src/service/submit.ts) |
| **Postgres queue** | Jobs, leases, content-addressed documents, hash-chain ledger. `SKIP LOCKED` claims, `LISTEN/NOTIFY` wake-ups | [`db/`](repo:db) |
| **Render worker** | Claims a job, heartbeats its lease, renders in a warm Chromium pool, stores the PDF, appends the ledger | [`src/worker`](repo:src/worker), [`src/render`](repo:src/render) |
| **Bundle assembler** | When all children of a bulk request finish, re-checks each PDF's hash and writes ZIP parts of at most 25 MB plus a manifest | [`src/bundle`](repo:src/bundle) |
| **Storage** | Content-addressed snapshots and PDFs. Presigned, time-limited URLs with HTTP Range | [`src/storage`](repo:src/storage) |
| **Verify** | Footer QR, public `GET/POST /v1/verify`, authenticated full-chain audit | [`src/verify`](repo:src/verify) |

## Single document

One round trip when the render finishes inside the hold window; otherwise the client polls. Slow
renders degrade to polling, never to a silent wait past the 3.5 s window.

=== "Sequence"

    ```mermaid
    sequenceDiagram
        autonumber
        participant D as Django
        participant A as PDF API
        participant Q as Postgres (queue)
        participant W as Render worker
        participant S as Storage

        D->>A: POST /v1/documents:render?wait=ms (Idempotency-Key)
        A->>S: PUT snapshot (content-addressed)
        A->>Q: INSERT job (interactive lane)
        Note over A: hold open up to 3.5 s,<br/>or answer 202 at once if queue depth ≥ 50
        Q-->>W: claim (interactive first)
        W->>S: GET snapshot
        Note over W: render (Puppeteer, network blocked)
        W->>S: PUT pdf (QR embedded)
        W->>Q: append ledger row (SHA-256 of final bytes)
        alt render finished inside the window
            A-->>D: 200 + presigned URL
        else still rendering
            A-->>D: 202 + requestId + etaSeconds
            D->>A: GET /v1/jobs/{id} (poll)
            A-->>D: 200 + presigned URL
        end
        D->>S: GET presigned URL (Range-resumable)
    ```

=== "Original diagram"

    ![Single-document data flow](assets/single-doc-flow.png)

    *This diagram predates the final route name; the code serves `POST /v1/documents:render`.*

## Bulk request

100 documents, one consistent snapshot. Each finished PDF is downloadable immediately; the ZIP bundle
follows once every child is done.

=== "Sequence"

    ```mermaid
    sequenceDiagram
        autonumber
        participant D as Django
        participant A as PDF API
        participant Q as Postgres queue
        participant W as Render workers
        participant B as Bundle assembler
        participant S as Storage

        Note over D: snapshot all documents (one REPEATABLE READ txn)
        D->>A: POST /v1/jobs (≤ 100 documents)
        A->>S: PUT snapshots (content-addressed)
        A->>Q: parent request + one child job per document
        A-->>D: 202 + requestId
        loop until every child finishes
            Q-->>W: claim next child (interactive lane first)
            W->>S: GET snapshot, render, PUT pdf
            W->>Q: ledger row, mark done
            D->>A: GET /v1/jobs/{id}
            A-->>D: counts by status, per-document URLs
        end
        Q-->>B: all children done
        Note over B: re-verify SHA-256 against the ledger
        B->>S: PUT zip parts (≤ 25 MB) + manifest
        D->>A: GET /v1/jobs/{id}/manifest
        A-->>D: bundle state + part URLs
        D->>S: GET each part (Range-resumable)
    ```

=== "Original diagram"

    ![Bulk request data flow](assets/bulk-req-flow.png)

A dropped connection costs one 25 MB part, not the whole bundle.

## Job lifecycle

```mermaid
flowchart LR
    S([submitted]) --> Q[queued]
    Q -->|"claimed<br/>(60 s lease)"| R[running]
    R -->|"PDF stored,<br/>ledger appended"| D([done])
    R -->|"retryable failure or<br/>lease expired, attempt &lt; 3"| Q
    R -->|"attempt 3 or<br/>not retryable"| F([permanent_failed])
```

A request's status is derived from its jobs: `queued`, `running`, `done`, `partial` (some failed) or
`failed`. A worker that dies mid-render loses its lease; a sweeper returns the job to the queue.

## Admission control

Checked in this order, in [`submit.ts`](repo:src/service/submit.ts). Thresholds are config defaults
([`config.ts`](repo:src/config.ts)).

| Order | Check | Outcome |
|---|---|---|
| 1 | Same `Idempotency-Key` and same body | Return the **original answer**, even if the service is busy now |
| 2 | Same key, different body | `409 idempotency_key_reuse` |
| 3 | Invalid document, unknown template, or more than 3,000 rows | `422` with a specific code, e.g. `document_too_large` |
| 4 | Queue depth + incoming > 5,000 | `429` + `Retry-After`, `scope: all` |
| 5 | Bulk request and queue depth ≥ 500 | `429` + `Retry-After`, `scope: bulk` (bulk is shed first) |
| 6 | Customer's active jobs + incoming > 2,000 | `429` + `Retry-After`, `scope: all` |
| 7 | Accepted: snapshot stored, job enqueued | Bulk: `202` + ETA |
| 8 | Single request and queue depth ≥ 50 | `202` immediately: a render could not finish inside the window |
| 9 | Single request, shallow queue | Hold up to 3.5 s: `200` + URL if done, else `202` |

`Retry-After` is the ETA ÷ 4, clamped to 5–300 s (30 s when no ETA exists yet). Idempotent replays are
answered *before* the busy checks, so a retry gets its original answer even when the service is full.

## Large documents get their own lane

Phase 1 did not reproduce "500+ rows crash Puppeteer": one render at a time completed every size up
to 6,000 rows at a 3 GB cap. The failure that did reproduce was **two concurrent large renders**.
So instead of chunked rendering:

| Rows | Behaviour |
|---|---|
| < 1,000 | Normal: shares both render slots |
| ≥ 1,000 | Runs exclusively; the other slot stays free for interactive work |
| > 3,000 | Rejected with `422 document_too_large` |

Reasoning and the rejected alternatives: [Decision 3](APPROACH.md#decision-3-large-documents-get-an-exclusive-lane-not-chunked-rendering).

## Tamper evidence: the build order matters

```mermaid
flowchart LR
    A[Render HTML to PDF] --> B["Embed footer QR<br/>(URL carrying the content hash)"]
    B --> C[SHA-256 of the<br/>final bytes]
    C --> D["Append to ledger<br/>(prev_hash chain)"]
    D --> E[Store PDF]
```

- The QR carries a **verification URL, never the PDF's own hash**: embedding the hash would change the
  bytes being hashed.
- The URL is keyed on the **content hash**, not the document id, because the id does not exist until
  after rendering ([dead end E8](docs/DEAD-ENDS.md)).
- `POST /v1/verify` classifies a file as `authentic`, `modified`, `not_recognised` or `unknown_document`;
  `GET /v1/ledger/verify` audits the whole chain.
- Without a KMS-signed ledger root this proves integrity against our own record, not non-repudiation.

## Co-residency with Django

```mermaid
flowchart LR
    subgraph host ["One r6i.large: 2 vCPU, 16 GB"]
        dj["Django<br/>CPUWeight 100"]
        pdf["PDF slice: API + worker + Chromium<br/>CPUWeight 20, hard MemoryMax"]
    end
    dj --> rds[("RDS Postgres")]
    pdf --> rds
    pdf --> s3[("S3")]
```

Under `CPUWeight` the kernel arbitrates in real time, with no Django utilisation figure needed. In the
contention test the renderer was throttled as expected: 44 PDFs/min against 272–381 uncontended.
Whether Django itself is protected is **inconclusive**: the stand-in CPU hog kept 71% and 107% of its
solo speed in two runs, because the uncontended baseline moved with the laptop's clock. Measuring
Django's real latency under a live renderer is still open ([load tests §5](docs/LOAD-TEST.md)).
Memory cannot be time-shared, so `MemoryMax` is a hard cap.

## Designed vs built

| Layer | Designed for production | Built and tested here |
|---|---|---|
| Object storage | S3 (presigned URLs), Glacier Deep Archive for the 8-year archive | Local disk behind the same `Storage` interface, HMAC-signed URLs with Range |
| Cache | Existing Redis (cache only; never the queue) | None |
| Queue | Postgres on RDS | Postgres, the same schema |
| Ledger integrity | KMS-signed root, S3 Object Lock | Hash chain only |
