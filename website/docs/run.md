# Run locally

You need Docker. Node 22 is only needed to run the tests and scripts outside containers.

## Start the stack

```bash
docker compose up -d --build          # postgres + PDF API :3100 + worker + demo ERP :3300
# open http://localhost:3300
```

| Port | Service |
|---|---|
| 3100 | PDF API |
| 3300 | Demo ERP |

Call the service directly: see [Render one document](api.md#render-one-document).

To put the demo on a public VM with HTTPS, follow [Deploy to a VM](deploy/DEPLOY.md).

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
npm run test:ui                                                      # browser click-through of the demo
```

Several tests were mutation-checked: the property was broken on purpose to confirm the test fails.
The ones that were *not* are in [Dead ends §E](docs/DEAD-ENDS.md).

## Reproduce the measurements

```bash
bash bench/sweep.sh && bash bench/sweep-cliff.sh && node bench/report.ts      # single-render benchmarks
bash bench/load.sh && bash bench/load2.sh && node bench/load/report.mjs       # whole-stack load tests
```

Raw results are in [`bench/results/`](repo:bench/results); the tables are generated from them, never
edited by hand ([benchmark tables](docs/benchmark-tables.md), [load tables](docs/load-tables.md)).
Read the threats to validity in [Benchmarks](docs/BENCHMARKS.md) first, and to measure on hardware
closer to the target, use [the VM rerun kit](docs/RUN-ON-VM.md).

## Build this documentation site

```bash
pip install -r website/requirements.txt
mkdocs serve                           # http://127.0.0.1:8000, live reload
mkdocs build --strict                  # fails on a broken link or anchor, as the Vercel build does
```

## Repository layout

| Path | What |
|---|---|
| [`src/api`](repo:src/api) | Fastify API: render, bulk jobs, status, manifest, signed files with Range, verify, health and metrics |
| [`src/worker`](repo:src/worker) | Lease-based job claim, heartbeat, render, store, ledger, retry; `LISTEN/NOTIFY` wake-up |
| [`src/render`](repo:src/render) | Warm Chromium pool, all network blocked, hard timeout that kills the browser, PDF date pinning |
| [`src/service/submit.ts`](repo:src/service/submit.ts) | Validation, admission control, idempotency, snapshot storage, enqueue |
| [`src/templates`](repo:src/templates) | Handlebars templates (`invoice-gst`, `purchase-order`), Zod schemas, the registry of types and versions |
| [`src/verify`](repo:src/verify) | Footer QR, verification endpoints and result page |
| [`src/bundle`](repo:src/bundle) | Bulk ZIP bundles: ≤ 25 MB parts, deterministic bytes, hash re-check, manifest |
| [`db/`](repo:db) | Migrations: queue, documents, hash-chain ledger |
| [`clients/django`](repo:clients/django) | The one-file client library the monolith would vendor, with tests |
| [`demo/`](repo:demo) | The demo ERP (Django + plain-JS UI) |
| [`deploy/`](repo:deploy) | Single-VM Compose stack with Caddy and automatic HTTPS |
| [`bench/`](repo:bench) | Measurement harnesses; raw results in `bench/results/` |
| [`test/`](repo:test) | Integration, end-to-end (real Chromium), chaos and UI tests |
| [`docs/`](repo:docs) | Benchmarks, load tests, dead ends, generated tables |
