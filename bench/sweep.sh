#!/usr/bin/env bash
# Phase 1 sweep: the exact commands behind docs/BENCHMARKS.md.
# Requires Docker. Run from the repo root:  bash bench/sweep.sh
# Raw results land in bench/results/*.jsonl (committed as evidence).
set -euo pipefail
export MSYS_NO_PATHCONV=1

IMG=tranzact-bench
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
mkdir -p bench/results

run() { # run <docker-args...> -- <bench-args...>
  docker run --rm -v "$OUT:/app/bench/results" "$@"
}

docker build -t "$IMG" .

ROWS=5,25,50,100,200,350,500,750,1000,1500

# 1+2. Main sweep at both ends of the CPU range (CPUWeight, not a quota, in production,
#      so the real value lies between). --memory=4g leaves room above the 3G slice cap.
for CPUS in 1 2; do
  run --cpus=$CPUS --memory=4g "$IMG" \
    npx tsx bench/run.ts --rows $ROWS --concurrency 1,2,3 --reps 5 --mem-reps 3 --label "main-cpus$CPUS"
done

# 3. OOM / shm arm at the production memory cap (MemoryMax=3G), default 64 MB /dev/shm,
#    with and without --disable-dev-shm-usage. Larger row counts to find the cliff.
BIG=500,1000,1500,2500,4000
run --cpus=2 --memory=3g "$IMG" \
  npx tsx bench/run.ts --rows $BIG --concurrency 1 --reps 3 --mem-reps 1 --label "oom-shm-default"
run --cpus=2 --memory=3g "$IMG" \
  npx tsx bench/run.ts --rows $BIG --concurrency 1 --reps 3 --mem-reps 1 --disable-dev-shm --label "oom-shm-disabled"

# 4. Cold vs warm browser (what a browser pool buys).
run --cpus=1 --memory=4g "$IMG" \
  npx tsx bench/run.ts --rows 5,25,100 --concurrency 1 --reps 5 --mem-reps 1 --cold --label "cold-cpus1"

# 5. Are PDFs byte-reproducible? (gates the canary and ledger design)
run --cpus=2 --memory=4g "$IMG" npx tsx bench/determinism.ts | tee bench/results/determinism.txt
