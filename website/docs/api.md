# API reference

The service is called by the Django monolith, not by browsers. Source of truth:
[`src/api/app.ts`](repo:src/api/app.ts) and the Zod schemas in
[`src/shared/schemas.ts`](repo:src/shared/schemas.ts). Response bodies below show the real field
names; the values are illustrative.

## Conventions

| | |
|---|---|
| Auth | `Authorization: Bearer <service token>` on every route except those marked **public**. The monolith owns identity; the service trusts the shared token |
| Idempotency | `Idempotency-Key` (8–128 chars) is **required** on submit routes. Same key and same body replays the original answer; same key and a different body is `409` |
| Tenancy | Read routes need `X-Customer-Id`. Another customer's job answers `404`, not `403`, so existence is not confirmed |
| Downloads | Responses carry **presigned, time-limited URLs** (default 15 min). Bytes never pass through the API |

## Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /v1/documents:render?wait=ms` | token | One document. Holds up to 3.5 s, then `200` with a URL or `202` |
| `POST /v1/jobs` | token | Bulk: 1–100 documents, one consistent snapshot. `202` |
| `GET /v1/jobs/{id}` | token + customer | Status, counts, per-document URLs, bundle state, ETA |
| `GET /v1/jobs/{id}/manifest` | token + customer | What exists, what failed, which part holds each document |
| `GET /v1/documents/{id}/download` | token + customer | `302` to a fresh presigned URL |
| `GET /v1/files/*` | signed URL | Local-storage stand-in for S3, with `Range` support and CORS |
| `GET /v1/verify/{contentHash}` | **public** | Verification page (HTML) or JSON for a QR code's hash |
| `POST /v1/verify[?expected=hash]` | **public** | Upload a PDF; get a verdict |
| `GET /v1/ledger/verify` | token | Audit the whole hash chain (O(ledger): run it on a schedule) |
| `GET /healthz`, `/readyz`, `/metrics` | **public** | Liveness, readiness (database), Prometheus gauges for queue depth and recent jobs |

## Render one document

```bash
npx tsx scripts/payload.ts 25 | curl -s -X POST 'localhost:3100/v1/documents:render?wait=5000' \
  -H 'Authorization: Bearer dev-service-token-change-me' \
  -H "Idempotency-Key: demo-$(date +%s)" \
  -H 'Content-Type: application/json' --data-binary @-
```

The body (`scripts/payload.ts` generates a real one):

```json
{
  "customerId": "demo-customer",
  "provenance": { "capturedAt": "2026-10-18T09:30:00Z" },
  "document": {
    "docId": "INV-2026-0042",
    "documentType": "tax_invoice",
    "templateVersion": "invoice-gst@0.1.0",
    "data": { "...": "validated against the template's own schema" }
  }
}
```

`documentType` is `tax_invoice` or `purchase_order`. `capturedAt` is the snapshot time the PDF prints
as *Data as of*, and is kept out of the content hash so identical content still dedupes.

=== "200 ready"

    ```json
    {
      "status": "ready",
      "documentId": "0b1f0c3e-…",
      "contentHash": "9f2c…64 hex…",
      "downloadUrl": "https://…/v1/files/…?exp=…&sig=…"
    }
    ```

=== "202 accepted"

    Not finished inside the window, or the queue is already ≥ 50 deep. Poll `GET /v1/jobs/{id}`.

    ```json
    { "status": "accepted", "requestId": "6c0e…", "etaSeconds": 12 }
    ```

=== "422 rejected"

    The document can never render (invalid data, unknown template, `document_too_large` above 3,000 rows).

    ```json
    { "error": "document_too_large", "message": "…", "docId": "INV-2026-0042" }
    ```

=== "429 busy"

    Admission control. Honour `Retry-After` and re-send the **same** snapshot with the **same** key.

    ```json
    { "status": "busy", "retryAfterSeconds": 30, "scope": "bulk" }
    ```

## Bulk and status

`POST /v1/jobs` takes `{ customerId, provenance, documents: [...] }` with unique `docId`s and
answers `202 { status, requestId, replayed, etaSeconds }`. Then poll:

```json
{
  "requestId": "6c0e…",
  "status": "running",
  "total": 100,
  "counts": { "queued": 38, "running": 2, "done": 59, "permanentFailed": 1 },
  "etaSeconds": 41,
  "capturedAt": "2026-10-18T09:30:00Z",
  "jobs": [{ "docId": "…", "status": "done", "documentId": "…", "contentHash": "…", "downloadUrl": "…", "errorCode": null }],
  "bundle": { "state": "pending", "error": null, "parts": [] }
}
```

- Request `status`: `queued`, `running`, `done`, `partial` (some documents failed) or `failed`.
- `bundle.state`: `pending` → `building` → `ready`, or `unavailable` (every document failed) or `failed`.
- Each finished PDF is downloadable at once; the ZIP parts (≤ 25 MB, with `sha256` and document counts) appear when the bundle is `ready`.

## Resumable downloads

`/v1/files/*` honours `Range: bytes=N-`, suffix ranges (`bytes=-N`) and answers `416` for an
unsatisfiable one. A dropped connection resumes where it stopped:

```bash
curl -C - -o part-1.zip "<downloadUrl from the manifest>"
```

## Verify a PDF

=== "By QR hash"

    ```bash
    curl -s https://tranzact-pdf.duckdns.org/v1/verify/<64-hex content hash>
    # {"verdict":"issued","issuedAt":"…","templateVersion":"…","sha256":"…","ledgerSeq":123}
    ```

=== "Upload a file"

    ```bash
    curl -s -X POST --data-binary @invoice.pdf -H 'Content-Type: application/pdf' \
      "https://tranzact-pdf.duckdns.org/v1/verify?expected=<hash from the QR>"
    ```

| Verdict | Meaning |
|---|---|
| `authentic` | The file's SHA-256 equals what the ledger recorded |
| `modified` | The QR's document exists, but this file's bytes differ from the issued ones |
| `not_recognised` | No document with exactly these bytes was issued (no QR hash supplied) |
| `unknown_document` | The supplied QR hash is not in the ledger |
| `issued` | (GET) the hash is in the ledger and its entry is intact |
| `record_integrity_failure` | The ledger entry itself fails its hash check |

!!! note "Not built"
    Rate limiting on the public verify endpoints and a KMS-signed ledger root. See [Status](status.md).

## Limits and defaults

From [`src/config.ts`](repo:src/config.ts); all are environment-overridable.

| Setting | Default | Effect |
|---|---|---|
| `WAIT_MAX_MS` | 3,500 | Longest a single request is held |
| `DEPTH_SYNC_MAX` | 50 | At or above this queue depth, answer `202` immediately |
| `DEPTH_BULK_REJECT` | 500 | Bulk requests get `429` at or above this depth |
| `DEPTH_HARD_CAP` | 5,000 | Everything gets `429` beyond this |
| `PER_CUSTOMER_MAX_ACTIVE` | 2,000 | Per-customer active-job cap |
| `EXCLUSIVE_ROWS` / `MAX_ROWS` | 1,000 / 3,000 | Exclusive lane above the first; `422` above the second |
| `PRESIGN_TTL_SECONDS` | 900 | Lifetime of a download URL |
| `BUNDLE_PART_BYTES` | 25 MiB | ZIP part size |
| `WORKER_CONCURRENCY` | 2 | Render slots |
