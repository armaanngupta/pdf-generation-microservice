# TranZact PDF Service

A PDF generation microservice for an ERP: single documents and bulk requests of up to 100,
rendered with Puppeteer from HTML templates, buffered by a Postgres-backed queue, and designed
to run on the existing r6i.large next to the Django monolith.

The graded write-up is **[`APPROACH.md`](APPROACH.md)**. The code exists to produce measured
evidence for it, and a demo ERP lets you watch the non-functional requirements happen.

**Documentation site:** architecture, results, API and status, built from this repo with MkDocs (`website/`, `mkdocs.yml`) and deployed on Vercel (`vercel.json`). Preview locally: `pip install -r website/requirements.txt && mkdocs serve`.

**Live demo:** <https://tranzact-pdf.duckdns.org> (mock data, no login). Timings shown in the UI
are live readings from that VM, not benchmarks; the benchmark evidence is in [`docs/`](docs/).

| Main page: bulk generation, progress, ZIP bundle | Stress test: the stated peak and the queue |
|---|---|
| ![Demo ERP main page with a finished bulk request](assets/main-page.png) | ![Stress test page with live queue depth](assets/stress-test-page.png) |

## For reviewers: where to look

| Order | What | Where |
|---|---|---|
| 1 | The approach: capacity math, design decisions, cost, weaknesses | [`APPROACH.md`](APPROACH.md) |
| 2 | Architecture and the two data flows | [Architecture](#architecture) below, images in [`assets/`](assets/) |
| 3 | Dead ends and corrections, kept visible | [`docs/DEAD-ENDS.md`](docs/DEAD-ENDS.md) |
| 4 | Single-render benchmarks (CPU-seconds, memory, the "500+ rows OOM" claim) | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md), tables in [`docs/benchmark-tables.md`](docs/benchmark-tables.md) |
| 5 | Whole-stack load tests (saturation, burst and drain, CPU containment, chaos) | [`docs/LOAD-TEST.md`](docs/LOAD-TEST.md), tables in [`docs/load-tables.md`](docs/load-tables.md) |
| 6 | The live demo, or run it locally | [Demo ERP](#demo-erp) |
| 7 | Planning record (start at `09`, then `08`) | [`.claude/plan/`](.claude/plan/), rules in [`.claude/CLAUDE.md`](.claude/CLAUDE.md) |

Every number in `APPROACH.md` is either measured (and cited to a file above) or an arithmetic
derivation shown in full; anything else is labelled `ESTIMATE — unverified`. **All measurements
come from a dev laptop under Docker, not an r6i.large** (see [Known limits](#known-limits)).

## Architecture

![Architecture: components, communication, storage, queue and cache layers](assets/architecture-diagram.png)

*Designed production layers: S3, Glacier and Redis. The built system uses local disk behind the
same storage interface and no Redis.*

| Single document (one round trip when fast, polling when not) | Bulk request (one consistent snapshot, ZIP parts) |
|---|---|
| ![Single-document data flow](assets/single-doc-flow.png) | ![Bulk request data flow](assets/bulk-req-flow.png) |

Key points (reasoning and alternatives in `APPROACH.md` §4):
- **Queue-buffered, not real-time.** Postgres queue (`FOR UPDATE SKIP LOCKED`), interactive and bulk lanes, admission control that answers `429 Retry-After` instead of growing without bound.
- **Consistent bulk data.** Django snapshots every record in one `REPEATABLE READ` transaction; workers render only from that snapshot.
- **Unreliable connections.** Signed download URLs with HTTP Range, bulk output split into ≤25 MB ZIP parts with a manifest.
- **Tamper evidence.** SHA-256 of the final bytes in a hash-chained ledger, footer QR to a public verify endpoint.
- **Co-residency.** `CPUWeight=20` and a hard memory cap, so Django always wins CPU contention.

## Headline results

All from a dev laptop in Docker with CPU limits standing in for the shared host. Full tables
and the threats to validity are in the linked docs.

| Question | Result | Source |
|---|---|---|
| Is "2–3 s and ~400 MB per PDF" true? | Only for ~750–1,000-row documents. Typical ones: ~0.1–0.5 s, ~0.3–0.5 CPU-s, 32–66 MB | `docs/BENCHMARKS.md` |
| Does 500+ rows crash Puppeteer? | Not reproduced: no failure up to 6,000 rows one at a time at a 3 GB cap. Two concurrent 4,000-row renders did fail | `docs/BENCHMARKS.md` |
| Whole-stack throughput | ~136–163 PDFs/min at 2 CPUs, ~70–78 at 1 CPU, ~44 at the CPU-weight floor, against ~2.84/min long-run demand | `docs/LOAD-TEST.md` |
| Is the 5 s single-download target met? | Yes at normal load (end-to-end p95 573 ms). **No during a sustained burst**: at the stated peak the queue grows and interactive requests wait 21 s (10 s burst) to 126 s (60 s burst) at the median | `docs/LOAD-TEST.md` |
| Burst drain | 91 s after a 10 s burst, 333 s after a 60 s burst (2 CPUs, measured); longer bursts are estimates | `APPROACH.md` §3.4 |
| Monthly cost | $4.02 incremental, 2.7% of the $150 ceiling (about 70% if the whole instance were charged) | `APPROACH.md` §8 |

The honest limitation is **burst latency, not throughput**, and burst duration is not
specified in the brief. `APPROACH.md` §3.4 shows how drain time scales with it.

## Demo ERP

A Django app with mock invoices and purchase orders, styled after TranZact's public branding
(not the real product UI). Django takes the consistent snapshot and calls the service with the
service token; the browser downloads straight from the signed URL. It makes the NFRs visible:

- **Single download:** step timeline with live timers, click → first byte against the 5 s target, then *Verify this file* and *Tamper & verify* (flips one byte; expect "Modified").
- **Connection toggle** (header): *Slow* throttles the next download; *Drops mid-download* cuts it at 45% and resumes with `Range: bytes=N-`.
- **Bulk:** select rows and generate; per-document grid, progress, service ETA, ZIP parts with their own progress, manifest, stale-data flags. *Edit* changes a record so an earlier PDF is flagged stale.
- **Stress test:** presets include the assignment's stated peak; live queue-depth chart, answer and completion percentiles, 429 count, drain time, and a "try one download during the burst" probe.
- **Service health** (queue, hash-chain audit) and **Verify a PDF** (drop any file).

Re-downloading an unchanged record is fast because identical content is not re-rendered
(content-addressed); press *Edit* first to force a fresh render.

## Run locally

```bash
docker compose up -d --build          # postgres + PDF API :3100 + worker + demo ERP :3300
# open http://localhost:3300
```

Call the service directly:

```bash
npx tsx scripts/payload.ts 25 | curl -s -X POST 'localhost:3100/v1/documents:render?wait=5000' \
  -H 'Authorization: Bearer dev-service-token-change-me' -H "Idempotency-Key: demo-$(date +%s)" \
  -H 'Content-Type: application/json' --data-binary @-
```

Deploy the demo to a VM with HTTPS: [`deploy/DEPLOY.md`](deploy/DEPLOY.md).

## Tests

```bash
npm install --ignore-scripts && npm run typecheck && npm test        # unit
docker run -d --rm --name pdf-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
npm run test:integration                                             # API + worker + Postgres, fake renderer
docker build -t tranzact-bench .                                     # real Chromium end to end
docker run --rm --cpus=2 --memory=3g \
  -e PDF_TEST_DATABASE_URL=postgres://postgres:test@host.docker.internal:54329/postgres \
  tranzact-bench npx tsx --test test/e2e/real-render.test.ts
cd clients/django && python -m unittest -v                           # Django client library
docker compose exec erp python manage.py test core                   # demo ERP (stack running)
npm run test:ui                                                      # browser click-through of the demo (CHROME_PATH=... for installed Chrome)
```

## Reproduce the measurements

```bash
bash bench/sweep.sh && bash bench/sweep-cliff.sh && node bench/report.ts      # single-render benchmarks
bash bench/load.sh && bash bench/load2.sh && node bench/load/report.mjs       # whole-stack load tests
```

Raw results are in `bench/results/`; the tables in `docs/` are generated from them, never edited
by hand. Read the threats to validity in `docs/BENCHMARKS.md` first.

## Repository layout

| Path | What |
|---|---|
| `src/api` | Fastify API: `POST /v1/documents:render?wait=ms`, `POST /v1/jobs` (bulk), `GET /v1/jobs/:id` and `/manifest`, signed `GET /v1/files/*` with Range, public `GET/POST /v1/verify`, `/healthz` `/readyz` `/metrics` |
| `src/worker` | Lease-based job claim, heartbeat, render, store, ledger, retry; `LISTEN/NOTIFY` wake-up |
| `src/render` | Warm Chromium pool, all network blocked, hard timeout that kills the browser, PDF date pinning |
| `src/service/submit.ts` | Validation, admission control, idempotency, snapshot storage, enqueue |
| `src/templates` | Handlebars templates (`invoice-gst`, `purchase-order`), Zod schemas, and the registry of renderable types and versions |
| `src/verify` | Footer QR (content-hash URL), verification endpoints and result page |
| `src/bundle` | Bulk ZIP bundles: ≤25 MB parts, deterministic bytes, hash re-check, manifest |
| `db/` | Migrations: queue, documents, hash-chain ledger |
| `clients/django` | The one-file client library the monolith would vendor, with tests |
| `demo/` | The demo ERP (Django + plain-JS UI) |
| `deploy/` | Single-VM Compose stack with Caddy and automatic HTTPS |
| `bench/` | Measurement harnesses; raw results in `bench/results/` |
| `test/` | Integration, end-to-end (real Chromium), chaos and UI tests |
| `docs/` | Benchmarks, load tests, dead ends, generated tables |
| `assets/` | Diagrams and screenshots used in this README and `APPROACH.md` |
| `.claude/` | Planning documents and the project rules |

## Known limits

- **Not run on an r6i.large.** Every capacity and latency number comes from a dev laptop; shapes transfer, absolute numbers do not. A rerun kit exists ([`docs/RUN-ON-VM.md`](docs/RUN-ON-VM.md)) but was not executed.
- **Not built:** S3 storage (local disk behind the same interface), 7-day bundle expiry, chunked rendering (demoted after the "500+ rows OOM" claim did not reproduce), the KMS-signed ledger root, rate limiting on the public verify endpoints.
- **Not measured:** Django's own latency under contention with a live renderer on the same host; real templates with images and embedded fonts (benchmarks use synthetic templates).
- **A sustained burst of interactive requests cannot meet the 5 s target on this hardware.** The design degrades to async with an ETA and says so.

Details and the reasoning for each are in `APPROACH.md` §6.
