# TranZact PDF service

A PDF generation microservice for an ERP: single and bulk (≤100) documents, rendered with
Puppeteer from HTML templates, queue-buffered, co-resident with Django on the existing
r6i.large. The graded deliverable is `APPROACH.md` plus the architecture diagram; this code
exists to produce measured evidence for them. Start with `.claude/CLAUDE.md` and
`.claude/plan/09-design-under-fixed-assumptions.md`.

## What exists

| Path | What |
|---|---|
| `src/api` | Fastify API: `POST /v1/documents:render?wait=ms`, `POST /v1/jobs` (bulk), `GET /v1/jobs/:id`, `GET /v1/documents/:id/download`, signed `GET /v1/files/*` with Range, `/healthz` `/readyz` `/metrics` |
| `src/worker` | Lease-based job claim (`FOR UPDATE SKIP LOCKED`), heartbeat, render, store, ledger, retry; `LISTEN/NOTIFY` wake-up |
| `src/render` | Warm Chromium pool, network fully blocked, hard timeout that kills the browser, PDF date pinning |
| `src/service/submit.ts` | Validation, admission control, idempotency, snapshot storage, enqueue |
| `src/templates` | Handlebars templates (`invoice-gst`, `purchase-order`), their Zod schemas, and `registry.ts`, the single place that says which document types and versions can be rendered |
| `src/verify` | Footer QR (content-hash URL, deterministic SVG), public verification endpoints and the HTML result page |
| `src/bundle` | Bulk ZIP bundles: ≤25 MB STORE-mode parts, deterministic bytes, per-PDF hash re-check, leased assembly with retry; manifest for resumable downloads (`GET /v1/jobs/:id/manifest`) |
| `db/` | Migrations (queue, documents, hash-chain ledger) and the queue SQL |
| `bench/` | Phase 1 measurement harness; raw results in `bench/results/` |
| `docs/` | `BENCHMARKS.md`, `DEAD-ENDS.md`, generated tables |

**Not built yet:** rate limiting on the public verify endpoints, the KMS-signed ledger root,
S3 storage (local disk stands in behind the same interface), 7-day bundle expiry (an S3
lifecycle rule in production), chunked rendering, real-hardware benchmarks.

## Run it

```bash
docker compose up --build                       # postgres + api (localhost:3100) + worker
npx tsx scripts/payload.ts 25 | curl -s -X POST 'localhost:3100/v1/documents:render?wait=5000' \
  -H 'Authorization: Bearer dev-service-token-change-me' -H "Idempotency-Key: demo-$(date +%s)" \
  -H 'Content-Type: application/json' --data-binary @-
```

## Test it

```bash
npm install --ignore-scripts && npm run typecheck && npm test         # unit
docker run -d --rm --name pdf-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
npm run test:integration                                              # API + worker + Postgres, fake renderer
docker build -t tranzact-bench .                                      # real Chromium end-to-end
docker run --rm --cpus=2 --memory=3g \
  -e PDF_TEST_DATABASE_URL=postgres://postgres:test@host.docker.internal:54329/postgres \
  tranzact-bench npx tsx --test test/e2e/real-render.test.ts
```

## Reproduce the benchmarks

`bash bench/sweep.sh && bash bench/sweep-cliff.sh && node bench/report.ts`. Read the
threats-to-validity in `docs/BENCHMARKS.md` first: the numbers were taken on a dev laptop,
not an r6i.large.
