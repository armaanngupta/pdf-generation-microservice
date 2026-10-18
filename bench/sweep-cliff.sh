#!/usr/bin/env bash
# Phase 1 follow-up: baseline did NOT fail up to 4000 rows at the production memory cap
# (MemoryMax=3G) with one render at a time. Where is the cliff, and does concurrency of
# heavy documents move it? Run from the repo root:  bash bench/sweep-cliff.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=tranzact-bench
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
run() { docker run --rm -v "$OUT:/app/bench/results" "$@"; }

docker build -t "$IMG" .

# Single render, larger documents: find the single-render cliff.
run --cpus=2 --memory=3g "$IMG" \
  npx tsx bench/run.ts --rows 6000,8000,12000 --concurrency 1 --reps 2 --mem-reps 1 \
  --timeout-ms 240000 --label "cliff-single-3g"

# Concurrent heavy documents at the 3 GB cap: does the second heavy render push us over?
run --cpus=2 --memory=3g "$IMG" \
  npx tsx bench/run.ts --rows 2500,4000 --concurrency 2 --reps 2 --mem-reps 1 \
  --timeout-ms 240000 --label "cliff-concurrent-3g"

# Determinism (all renders compared, normalised and raw).
run --cpus=2 --memory=4g "$IMG" npx tsx bench/determinism.ts | tee bench/results/determinism.txt
