---
title: Overview
hide:
  - navigation
  - toc
---

# TranZact PDF Service

A PDF generation microservice for an ERP: single documents and bulk requests of up to 100,
rendered with Puppeteer from HTML templates, buffered by a Postgres-backed queue, and sized to run
on the **existing r6i.large next to the Django monolith**, with no new compute.

<div class="hero-actions" markdown>
[:material-open-in-new: Live demo](https://tranzact-pdf.duckdns.org){ .md-button .md-button--primary }
[:material-file-document-outline: Read the approach](APPROACH.md){ .md-button }
[:material-sitemap-outline: Architecture](architecture.md){ .md-button }
[:fontawesome-brands-github: Source](https://github.com/armaanngupta/pdf-generation-microservice){ .md-button }
</div>

![Demo ERP main page with a finished bulk request](assets/main-page.png)

<div class="grid cards" markdown>

-   :material-tray-full: **Queue-buffered, not real-time**

    ---

    Requests land in a Postgres queue (`FOR UPDATE SKIP LOCKED`) with an interactive lane and a
    bulk lane. When the queue is deep the service answers `429 Retry-After` instead of growing
    without bound.

    [:octicons-arrow-right-24: Architecture](architecture.md)

-   :material-chart-line: **Measured, not assumed**

    ---

    The brief's "2–3 s and ~400 MB per PDF" was tested. It holds for ~750–1,000-row documents,
    not typical ones. Every number in the write-up cites a measurement or shows its arithmetic.

    [:octicons-arrow-right-24: Results at a glance](results.md)

-   :material-source-branch: **Consistent bulk data**

    ---

    Django snapshots every record in one `REPEATABLE READ` transaction and workers render only from
    that snapshot, so document 1 and document 87 agree by construction.

    [:octicons-arrow-right-24: Design decisions](decisions.md)

-   :material-shield-check-outline: **Tamper evidence**

    ---

    SHA-256 of the final bytes in a hash-chained ledger, and a footer QR on every PDF that points
    to a public verify endpoint.

    [:octicons-arrow-right-24: API reference](api.md)

</div>

## Headline results

All measured on a dev laptop under Docker with CPU limits, **not on an r6i.large**. Shapes
transfer, absolute numbers do not. Full tables and threats to validity are in the linked pages.

| Question | Result | Source |
|---|---|---|
| Is "2–3 s and ~400 MB per PDF" true? | Only for ~750–1,000-row documents. Typical ones: ~0.1–0.5 s, ~0.3–0.5 CPU-s, 32–66 MB | [Benchmarks](docs/BENCHMARKS.md) |
| Does 500+ rows crash Puppeteer? | Not reproduced: no failure up to 6,000 rows one at a time at a 3 GB cap. Two concurrent 4,000-row renders did fail | [Benchmarks](docs/BENCHMARKS.md) |
| Whole-stack throughput | ~136–163 PDFs/min at 2 CPUs, ~70–78 at 1 CPU, ~44 at the CPU-weight floor, against ~2.84/min long-run demand | [Load tests](docs/LOAD-TEST.md) |
| Is the 5 s single-download target met? | Yes at normal load (end-to-end p95 573 ms). **No during a sustained burst**: at the stated peak, interactive requests wait 21 s (10 s burst) to 126 s (60 s burst) at the median | [Load tests](docs/LOAD-TEST.md) |
| Monthly cost | $4.02 incremental, 2.7% of the $150 ceiling (about 70% if the whole instance were charged) | [Approach §8](APPROACH.md#8-cost-estimation) |

!!! warning "The honest limitation"
    It is **burst latency, not throughput**. The stated peak of 2,000 PDFs/min is an arrival rate
    the queue absorbs, never a provisioning target, and burst *duration* is not given in the brief.
    A sustained burst of interactive requests cannot meet 5 s on this hardware, and the service
    says so with a `202` and an ETA instead of holding the connection.
    See [Approach §3.4](APPROACH.md#34-burst-duration-dominates-everything-and-it-is-unspecified).

## Where to start

| If you have | Read | Then |
|---|---|---|
| **5 minutes** | This page, then the [architecture](architecture.md) diagrams | Try the [live demo](demo.md) |
| **20 minutes** | [Approach](APPROACH.md): capacity math, six decisions, cost, weaknesses | [Results](results.md) |
| **An hour** | [Benchmarks](docs/BENCHMARKS.md) and [load tests](docs/LOAD-TEST.md) | [Dead ends](docs/DEAD-ENDS.md): what the data refuted |
| **Code to run** | [Run locally](run.md), [API reference](api.md) | [Status](status.md): built, not built, not measured |

## Constraints this design works within

| Constraint | Value | Consequence |
|---|---|---|
| Compute | Existing r6i.large (2 vCPU, 16 GB) beside Django. No serverless, no extra instances | Rendering runs under `CPUWeight=20` so Django always wins CPU contention |
| Budget | ₹12,500 (~$150) per month for one customer | Modelled incremental cost is 2.7% of it |
| Volume | 30,000 PDFs/month for that same customer | ~2.84 PDFs/min over business hours |
| Stated peak | 1,000 single + 10 bulk × 100 per minute = 2,000 PDFs/min | Absorbed by the queue, not rendered live |
| Goal | A 5 s start for a single download; bulk in reasonable time | Met at normal load, not in a sustained burst |

!!! info "About this site"
    The pages here are built from the repository: [APPROACH.md](APPROACH.md) and everything under
    `docs/` are published unmodified, so the numbers on this site are the same ones in the repo.
    Planning notes live in the repository under
    [`.claude/plan/`](repo:.claude/plan/).
