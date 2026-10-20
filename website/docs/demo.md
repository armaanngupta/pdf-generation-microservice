# Live demo

[:material-open-in-new: Open the demo ERP](https://tranzact-pdf.duckdns.org){ .md-button .md-button--primary }

A Django app with mock invoices and purchase orders, styled after TranZact's public branding (not the
real product UI). Django takes the consistent snapshot and calls the service with the service token;
the browser downloads straight from the signed URL. It exists to make the non-functional requirements
visible.

!!! warning "The timings are live, not benchmarks"
    The numbers in the UI are live readings from a single small VM and whatever else is running on it.
    Do not quote them. The benchmark evidence is on the [Results](results.md) page.

| Main page: bulk generation, progress, ZIP bundle | Stress test: the stated peak and the queue |
|---|---|
| ![Demo ERP main page with a finished bulk request](assets/main-page.png) | ![Stress test page with live queue depth](assets/stress-test-page.png) |

## Things to try

=== "Single download"

    1. Open an invoice and click generate. A step timeline with live timers shows click → first byte
       against the 5 s target.
    2. Click **Verify this file**: the service confirms the PDF is authentic.
    3. Click **Tamper & verify**: it flips one byte and the service answers **Modified**.

=== "Flaky connections"

    1. In the header, set the connection toggle to **Drops mid-download**.
    2. Start a download. It is cut at 45% and resumes with `Range: bytes=N-`, re-sending only the rest.
    3. **Slow** throttles the next download instead.

=== "Bulk"

    1. Select rows and generate. A per-document grid, progress, service ETA and ZIP parts (each with
       its own progress) appear, plus the manifest.
    2. Press **Edit** on a record, then look at an earlier PDF: it is flagged **stale**, because the
       snapshot was taken at click time.

=== "Stress test"

    1. Pick a preset, including the assignment's stated peak.
    2. Watch the queue-depth chart, answer and completion percentiles, the `429` count and the drain time.
    3. Use **try one download during the burst** to see an interactive request wait in line.

Also on the site: **Service health** (queue depth, hash-chain audit) and **Verify a PDF** (drop any file).

!!! tip "Why a re-download is instant"
    Identical content is not re-rendered (it is content-addressed). Press **Edit** first to force a
    fresh render.

## How the demo calls the service

```mermaid
sequenceDiagram
    participant U as Browser
    participant E as Demo ERP (Django)
    participant P as PDF service
    participant S as Signed file URL
    U->>E: Generate
    E->>E: Read records + updated_at (REPEATABLE READ)
    E->>P: POST /v1/documents:render (service token, Idempotency-Key)
    P-->>E: 200 or 202 + download URL
    E-->>U: URL
    U->>S: GET (Range, CORS)
```

The vendored client is one file, [`clients/django/pdf_client.py`](repo:clients/django/pdf_client.py).
After a `429` it re-sends the *click-time* snapshot with the same key, so waiting never makes a PDF
newer than the click. The demo is a test harness, not the production integration.
