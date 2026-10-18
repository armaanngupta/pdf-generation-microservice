#!/usr/bin/env bash
# Phase 5, second pass: re-runs what the first pass could not support.
#  - burst60 was corrupted by the laptop sleeping mid-run (its DB timestamps jumped ~50 min), so
#    the invalid file is kept for the record and the burst is repeated (the harness now flags this);
#  - the overload region is re-measured with a 1 s client poll, because 100 ms polling from ~100
#    outstanding requests inside the same CPU quota steals CPU from the service it measures;
#  - containment is replicated, and single-request latency under a CPU hog is measured.
#   bash bench/load2.sh        (about 30 minutes; keep the machine awake)
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=tranzact-bench
DB="${PDF_TEST_DATABASE_URL:-postgres://postgres:test@host.docker.internal:54329/postgres}"
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
mkdir -p bench/results
docker build -q -t "$IMG" . >/dev/null
run() { docker run --rm -e "PDF_TEST_DATABASE_URL=$DB" -v "$OUT:/app/bench/results" "$@"; }

if [ -f bench/results/load-burst60-cpus2.jsonl ]; then
  mv bench/results/load-burst60-cpus2.jsonl bench/results/load-burst60-cpus2-INVALID-machine-slept.jsonl
fi

run --cpus=2 --memory=3g "$IMG" npx tsx bench/load/burst.ts --seconds 60 --label burst60-cpus2
run --cpus=2 --memory=3g "$IMG" npx tsx bench/load/saturation.ts --rates 120,180,240,300 --poll-ms 1000 --label sat-cpus2-poll1000
run --cpus=1 --memory=3g "$IMG" npx tsx bench/load/saturation.ts --rates 80,120,160 --poll-ms 1000 --label sat-cpus1-poll1000
bash bench/containment.sh
bash bench/containment-latency.sh
