#!/usr/bin/env bash
# Single-request latency while a CPU hog (Django standing in) saturates the SAME two CPUs and the
# renderer has 1/5 of its CPU weight (205 vs 1024, the ratio of CPUWeight=20 vs 100).
# This is the corner 09 B.7 flagged: continuous Django saturation. Does p95 hold at normal load?
#   bash bench/containment-latency.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=tranzact-bench
DB="${PDF_TEST_DATABASE_URL:-postgres://postgres:test@host.docker.internal:54329/postgres}"
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
CPUSET="${CPUSET:-0,1}"
mkdir -p bench/results

docker rm -f hog-latency >/dev/null 2>&1 || true
docker run -d --name hog-latency --cpuset-cpus="$CPUSET" --cpu-shares=1024 "$IMG" node bench/load/hog.mjs 2 1200 >/dev/null
trap 'docker rm -f hog-latency >/dev/null 2>&1 || true' EXIT
sleep 4
docker run --rm --cpuset-cpus="$CPUSET" --cpu-shares=205 --memory=3g -e "PDF_TEST_DATABASE_URL=$DB" \
  -v "$OUT:/app/bench/results" "$IMG" \
  npx tsx bench/load/saturation.ts --rates 10,20,30,40 --min-samples 20 --poll-ms 500 --label sat-under-hog
