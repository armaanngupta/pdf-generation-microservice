#!/usr/bin/env bash
# Phase 1 re-run on a real VM that approximates the production r6i.large
# (GCP n2-highmem-2 with Intel Ice Lake, or an actual AWS r6i.large).
# Run from the repo root on the VM, as root (Docker):   sudo bash bench/vm-run.sh
# Takes roughly 1-1.5 hours. Results: bench/results/*.jsonl + bench/results/vm-info.txt,
# packed into bench-results-<hostname>.tgz.
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1

mkdir -p bench/results
{
  echo "== date";   date -u
  echo "== lscpu";  lscpu
  echo "== memory"; free -m
  echo "== kernel"; uname -a
  echo "== os";     cat /etc/os-release
  echo "== cgroup fs type (cgroup2fs = v2, tmpfs = v1)"; stat -fc %T /sys/fs/cgroup
  echo "== docker"; docker --version
  echo "== cloud (best effort)"
  curl -s -m 2 -H 'Metadata-Flavor: Google' 'http://metadata.google.internal/computeMetadata/v1/instance/machine-type' || true
  echo
  curl -s -m 2 'http://169.254.169.254/latest/meta-data/instance-type' || true
  echo
} > bench/results/vm-info.txt 2>&1
cat bench/results/vm-info.txt | grep -E "Model name|Thread|Core|^CPU\(s\)|MHz|Mem:" || true

# 1. Same sweep as the laptop (main cpus1/cpus2, OOM/shm arms, cold, determinism).
bash bench/sweep.sh

# 2. Cliff runs (6000/8000/12000 rows at 3g, concurrent heavy, determinism again).
bash bench/sweep-cliff.sh

OUT="$(pwd)/bench/results"
IMG=tranzact-bench

# 3. The question the laptop run could not answer: is the 8000-row failure the 3 GB cap
#    or an intrinsic Chromium limit? A 16 GB VM has room for a 6 GB container.
docker run --rm --cpus=2 --memory=6g -v "$OUT:/app/bench/results" "$IMG" \
  npx tsx bench/run.ts --rows 8000 --concurrency 1 --reps 2 --mem-reps 1 \
  --timeout-ms 300000 --label cliff-single-6g || true

# 4. Contention. A "Django-like" container saturates the CPUs; the renderer gets
#    docker CPU shares in the same ratio as CPUWeight=20 vs 100 (205 : 1024).
#    No --cpus quota: only weights arbitrate, like the production slice.
docker build -t tranzact-stress -f Dockerfile.stress .
cleanup() { docker rm -f django-sim >/dev/null 2>&1 || true; }
trap cleanup EXIT

NPROC="$(nproc)"
for LOAD in "$NPROC" 1; do
  # LOAD=nproc : Django saturates every vCPU (the "floor").  LOAD=1 : Django busy on one vCPU.
  cleanup
  docker run -d --name django-sim --cpu-shares=1024 tranzact-stress stress-ng --cpu "$LOAD" --timeout 0 >/dev/null
  sleep 5
  docker run --rm --cpu-shares=205 --memory=3g -v "$OUT:/app/bench/results" "$IMG" \
    npx tsx bench/run.ts --rows 25,100,500,1000 --concurrency 1,2 --reps 5 --mem-reps 1 \
    --label "contended-stress${LOAD}"
  cleanup
done

tar czf "bench-results-$(hostname).tgz" bench/results
echo "done: bench-results-$(hostname).tgz"
