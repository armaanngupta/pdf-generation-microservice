# Status

What exists, what does not, and what has not been measured. Kept deliberately blunt: a reviewer should
not have to discover any of this.

## Built and tested

| Area | State |
|---|---|
| Single-document and bulk render paths | Built. API, worker, renderer, submit service, migrations |
| Bulk ZIP bundles | Built. Parts ≤ 25 MB, deterministic, per-PDF hash re-check, leased assembly, manifest |
| Templates | `invoice-gst` and `purchase-order`, behind one registry. Escaping tested and mutation-checked |
| Tamper verification | Footer QR + URL (content-hash keyed), public verify, authenticated full-chain audit |
| Phase 1 benchmarks | Done on a dev laptop: [Benchmarks](docs/BENCHMARKS.md) |
| Phase 5 load and chaos tests | Done on a dev laptop: [Load tests](docs/LOAD-TEST.md) |
| Demo ERP | Built and [deployed](demo.md); makes the NFRs visible |
| Documentation | [Approach](APPROACH.md), [architecture](architecture.md), this site |

Test suites: unit, integration (real Postgres), end-to-end (real Chromium, in Docker), Django client,
demo ERP and a browser click-through. How to run them: [Run locally](run.md#tests).

## Not built

| Item | Why it is acceptable here |
|---|---|
| S3 storage | Local disk sits behind the same `Storage` interface |
| 7-day bundle expiry | In production this is an S3 lifecycle rule |
| Chunked rendering | Demoted: the "500+ rows OOM" claim did not reproduce |
| KMS-signed ledger root | The ledger proves integrity against our own record, not non-repudiation |
| Rate limiting on public verify | Designed, not built |
| IAM and egress hardening for the renderer | Designed ([Approach §7](APPROACH.md#7-one-thing-the-problem-statement-didnt-mention)); network access is already blocked in the browser |

## Not measured

| Gap | Effect |
|---|---|
| **Any run on an r6i.large** | Every capacity and latency number is from a laptop. If the real vCPU is ~2× slower, floor throughput roughly halves |
| Django's own latency under a live renderer | `CPUWeight` throttling the renderer is confirmed; the neighbour's protection is not isolated |
| Templates with images and embedded fonts | All benchmarks use synthetic templates with system fonts |
| 8,000-row / 6 GB rerun | The run hit a Docker limit itself ([C4](docs/DEAD-ENDS.md)) |
| Sustained 5-minute bursts | Extrapolated, not run |

## What to do next

1. Rerun the benchmarks and load tests on an r6i.large-class instance and replace every laptop number.
2. Measure real Django CPU instead of designing around its absence.
3. Add images and fonts to the templates and re-measure.
4. Load-test with a live Django process on the same host.
5. Record real burst shapes in production before anyone provisions for them.

At 10× load (300,000 PDFs/month ≈ 28/min) the architecture does not change. The trigger to move
rendering to its own small instance is *sustained Django load that keeps the PDF slice near its floor*,
not a fixed PDF volume ([Approach §6](APPROACH.md#6-weaknesses-future-improvements)).
