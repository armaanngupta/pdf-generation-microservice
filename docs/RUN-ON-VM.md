# Re-running Phase 1 on a VM that approximates the r6i.large

Why: the laptop results (`docs/BENCHMARKS.md`) came from a hybrid-core Intel i5-1235U under
Docker/WSL2 — not comparable in absolute terms to an r6i.large (2 vCPU = 2 hyperthreads of
one Ice Lake Xeon core, 16 GB). Shapes transfer; capacity numbers do not. A VM with the same
shape closes most of that gap. **It is still a proxy**: say "measured on <machine type> as
an r6i.large proxy" in `APPROACH.md`, with the `lscpu` output from `vm-info.txt`.

Cost: roughly an hour or two of a 2-vCPU/16 GB on-demand VM (check the provider's pricing
calculator — a few tens of cents at typical rates). **Delete the VM when done.**

## GCP (closest match: N2, Ice Lake, Mumbai)

Run these from your machine (needs `gcloud`, a project, and Compute Engine enabled).

```bash
ZONE=asia-south1-c          # if Ice Lake is not offered here, try -a or -b (see below)
gcloud compute instances create pdf-bench \
  --zone=$ZONE --machine-type=n2-highmem-2 \
  --min-cpu-platform="Intel Ice Lake" \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-size=50GB --boot-disk-type=pd-balanced
# If the command rejects the CPU platform for that zone:
gcloud compute zones describe $ZONE --format='value(availableCpuPlatforms)'
# pick a zone that lists Intel Ice Lake; if none does, drop --min-cpu-platform and
# accept what you get — vm-info.txt records the real CPU either way.
```

Package the repo (from the repo root; excludes dependencies, git history and planning):

```bash
tar --exclude=node_modules --exclude=.git --exclude=.claude --exclude=bench/results \
    --exclude=bench/results-gcp -czf pdf-bench.tgz .
gcloud compute scp pdf-bench.tgz pdf-bench:~ --zone=$ZONE
gcloud compute ssh pdf-bench --zone=$ZONE
```

On the VM:

```bash
mkdir tranzact && tar xzf pdf-bench.tgz -C tranzact && cd tranzact
sudo apt-get update && sudo apt-get install -y docker.io
nohup sudo bash bench/vm-run.sh > vm-run.log 2>&1 &     # ~1-1.5 h; safe to disconnect
tail -f vm-run.log                                      # Ctrl-C leaves it running
```

When `done: bench-results-<host>.tgz` appears, from your machine:

```bash
gcloud compute scp pdf-bench:~/tranzact/bench-results-*.tgz . --zone=$ZONE
mkdir -p bench/results-gcp && tar xzf bench-results-*.tgz -C bench/results-gcp --strip-components=2
node bench/report.ts bench/results-gcp docs/benchmark-tables-gcp.md
gcloud compute instances delete pdf-bench --zone=$ZONE        # stop the billing
```

## AWS (the real thing)

Same steps with an actual `r6i.large` in `ap-south-1` (Ubuntu 24.04 AMI): `scp` the tarball,
install Docker, run `sudo bash bench/vm-run.sh`. Prefer this if you have access; use GCP if
you do not. Terminate the instance afterwards.

## What the VM run adds beyond the laptop run

| Test | Label | Question it answers |
|---|---|---|
| Same sweep as the laptop | `main-cpus1`, `main-cpus2`, `oom-*`, `cold-*` | Absolute W, C, PDFs/min on a 2-vCPU-hyperthread host; the laptop-to-VM ratio |
| 8000 rows at 6 GB | `cliff-single-6g` | Is the 8000-row failure the 3 GB cap or an intrinsic Chromium limit? |
| Renderer vs a CPU hog, docker CPU shares 205:1024 (same ratio as `CPUWeight=20` vs 100), hog on every vCPU | `contended-stress2` | Replaces the *modelled* contention floor (~0.33 vCPU) with a measurement |
| Same, hog on one vCPU | `contended-stress1` | Django busy on one core |

The hog is `stress-ng`, a stand-in for Django. It is not Django: real Django bursts, waits on
I/O and uses memory. Treat the contended numbers as a bound, not a prediction.

## After the run

1. Compare `docs/benchmark-tables-gcp.md` with `docs/benchmark-tables.md`; record the
   per-row-count ratio of `C` in `docs/BENCHMARKS.md` (new section "VM re-run").
2. Replace the "2× slower" sensitivity in `09` §B.7 with the measured ratio, and replace the
   modelled floor with `contended-stress2`.
3. If the ratio is large, the old laptop capacity figures in `09` §A/§B.7 are superseded.
