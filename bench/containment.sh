#!/usr/bin/env bash
# Containment experiment: does a renderer with a small CPU weight protect a busy neighbour?
# Production gives pdf.slice CPUWeight=20 against Django's 100. Here: Docker CPU shares 205 vs
# 1024 (the same 1:5 ratio) with both containers pinned to the SAME two CPUs, so they really do
# compete. Replaces the MODELLED "floor" in 09 B.2/B.7 with a measurement.
#   bash bench/containment.sh        (needs Docker and a Postgres at PDF_TEST_DATABASE_URL)
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=tranzact-bench
DB="${PDF_TEST_DATABASE_URL:-postgres://postgres:test@host.docker.internal:54329/postgres}"
OUT="$(pwd -W 2>/dev/null || pwd)/bench/results"
LOGS=bench/tmp/containment
mkdir -p "$LOGS" bench/results
CPUSET="${CPUSET:-0,1}"

run_renderer() { # <label> ; renderer container: small weight, pinned to the shared CPUs
  docker run --rm --cpuset-cpus="$CPUSET" --cpu-shares=205 --memory=3g -e "PDF_TEST_DATABASE_URL=$DB" \
    -v "$OUT:/app/bench/results" "$IMG" npx tsx bench/load/closed-loop.ts --seconds 40 --warmup 10 --label "$1"
}
run_hog() { # <seconds>  ; "Django": full weight, same CPUs
  docker run --rm --cpuset-cpus="$CPUSET" --cpu-shares=1024 "$IMG" node bench/load/hog.mjs 2 "$1"
}

echo "== A. hog alone (20 s)"
run_hog 20 > "$LOGS/hog-alone.log"

echo "== B. renderer alone"
run_renderer cl-alone > "$LOGS/closed-alone.log" 2>&1
tail -1 "$LOGS/closed-alone.log"

echo "== C. renderer competing with the hog"
run_hog 100 > "$LOGS/hog-with.log" &   # outlasts the renderer run (~70 s)
HOG=$!
sleep 4
run_renderer cl-with-hog > "$LOGS/closed-with.log" 2>&1
tail -1 "$LOGS/closed-with.log"
wait $HOG 2>/dev/null || true

echo "== report (cpuset $CPUSET)"
node bench/load/containment-report.mjs "$LOGS/hog-alone.log" "$LOGS/hog-with.log" "$LOGS/closed-alone.log" "$LOGS/closed-with.log" | tee "bench/results/load-containment.json"
