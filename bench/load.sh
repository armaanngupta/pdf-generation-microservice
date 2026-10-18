#!/usr/bin/env bash
# Phase 5: the load / break-it suite. The exact commands behind docs/LOAD-TEST.md.
# Needs Docker and a Postgres reachable from containers (default: the disposable one on :54329).
#   bash bench/load.sh            (about 35-45 minutes; results in bench/results/load-*.jsonl)
set -euo pipefail
export MSYS_NO_PATHCONV=1

IMG=tranzact-bench
DB="${PDF_TEST_DATABASE_URL:-postgres://postgres:test@host.docker.internal:54329/postgres}"
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
mkdir -p bench/results

docker build -q -t "$IMG" . >/dev/null
run() { docker run --rm -e "PDF_TEST_DATABASE_URL=$DB" -v "$OUT:/app/bench/results" "$@"; }

# 1. Saturation sweeps: where does client-observed p95 cross 5 s? (open-loop Poisson arrivals)
run --cpus=2 --memory=3g "$IMG" npx tsx bench/load/saturation.ts --rates 20,60,120,180,240,300 --label sat-cpus2
run --cpus=1 --memory=3g "$IMG" npx tsx bench/load/saturation.ts --rates 20,40,80,120,160 --label sat-cpus1

# 2. Burst-and-drain at the stated peak mix (1,000 singles/min + 10 bulk/min x 100 docs).
run --cpus=2 --memory=3g "$IMG" npx tsx bench/load/burst.ts --seconds 10 --label burst10-cpus2
run --cpus=2 --memory=3g "$IMG" npx tsx bench/load/burst.ts --seconds 60 --label burst60-cpus2

# 3. Containment: renderer at 1/5 the CPU weight of a busy neighbour, same two CPUs.
bash bench/containment.sh

# 4. Chaos: SIGKILL the worker mid-bulk; browsers must die with it.
run --cpus=2 --memory=3g "$IMG" npx tsx --test test/chaos/kill-worker.test.ts | tee bench/results/load-chaos-kill-worker.txt
