// Saturation sweep: open-loop Poisson arrivals of single documents at rising rates; where does
// client-observed p95 (request sent -> download URL obtained, polling like the real client)
// cross the 5 s target? This is the experiment that proves or kills the SLA claim (08 M3).
//
//   docker run --rm --cpus=2 --memory=3g -e PDF_TEST_DATABASE_URL=... tranzact-bench \
//     npx tsx bench/load/saturation.ts --rates 20,60,120 --label sat-cpus2
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { cgroupCpuSeconds, cgroupLimits, mean, percentile } from '../lib.js';
import { LoadClient, type Sample, poissonOffsets } from './client.js';
import { startClockGuard, warnIfInvalid } from './clock.js';
import { startStack } from './stack.js';

const { values } = parseArgs({
  options: {
    rates: { type: 'string', default: '20,60,120,180,240' },
    'min-seconds': { type: 'string', default: '45' },
    'min-samples': { type: 'string', default: '30' },
    workers: { type: 'string', default: '2' },
    'poll-ms': { type: 'string', default: '100' },
    label: { type: 'string', default: 'sat' },
  },
});
const rates = (values.rates ?? '').split(',').map(Number).filter((n) => n > 0);
const minSeconds = Number(values['min-seconds']);
const minSamples = Number(values['min-samples']);
const label = values.label ?? 'sat';
const pollMs = Number(values['poll-ms']);
const outFile = `bench/results/load-${label}.jsonl`;
mkdirSync('bench/results', { recursive: true });

const stack = await startStack({ name: `load_${label.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`, env: { WORKER_CONCURRENCY: values.workers ?? '2' } });
const client = new LoadClient(stack.baseUrl);
const limits = await cgroupLimits();
// cpuset-only containers have no CFS quota (cgroup v1 reports -1): utilisation is then undefined.
const rawQuota = limits.cpuMax ? Number(limits.cpuMax.split(' ')[0]) / Number(limits.cpuMax.split(' ')[1]) : NaN;
const cpuQuota = rawQuota > 0 ? rawQuota : NaN;
appendFileSync(outFile, JSON.stringify({ header: { label, ...limits, workers: values.workers, minSeconds, minSamples, pollMs } }) + '\n');
console.log('env:', JSON.stringify({ label, ...limits, workers: values.workers }));

async function depth(): Promise<number> {
  const r = await stack.pool.query<{ n: string }>(`SELECT count(*) AS n FROM pdf.jobs WHERE status IN ('queued','running')`);
  return Number(r.rows[0]?.n ?? 0);
}
async function idle(): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if ((await depth()) === 0) return;
    await sleep(500);
  }
}

let seed = 1_000_000;
try {
  // Warm the browsers and caches; not recorded.
  await Promise.all(Array.from({ length: 6 }, () => client.single(seed++)));
  await idle();

  for (const rate of rates) {
    const seconds = Math.max(minSeconds, Math.ceil(((minSamples / rate) * 60) * 1.15));
    const offsets = poissonOffsets(rate, seconds);
    const samples: Sample[] = [];
    let maxDepth = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        maxDepth = Math.max(maxDepth, await depth().catch(() => 0));
        await sleep(500);
      }
    })();

    const guard = startClockGuard();
    const wall0 = Date.now();
    const cpu0 = await cgroupCpuSeconds();
    const t0 = performance.now();
    let lateMs = 0;
    const inflight: Promise<void>[] = [];
    for (const off of offsets) {
      const wait = t0 + off - performance.now();
      if (wait > 0) await sleep(wait);
      else lateMs = Math.max(lateMs, -wait);
      inflight.push(client.single(seed++, { pollMs }).then((s) => void samples.push(s)));
    }
    const sendEnd = performance.now();
    await Promise.all(inflight);
    const doneAt = performance.now();
    const cpu1 = await cgroupCpuSeconds();
    sampling = false;
    await sampler;
    const wall1 = Date.now();
    const clock = guard();
    warnIfInvalid(`${label} rate ${rate}`, clock);
    // Server-side latency (created -> done), independent of how often the client polls.
    const srv = (
      await stack.pool.query<{ ms: number }>(
        `SELECT (extract(epoch FROM (finished_at - created_at)) * 1000)::float8 AS ms FROM pdf.jobs
          WHERE status = 'done' AND attempt > 0 AND created_at >= to_timestamp($1 / 1000.0) AND created_at < to_timestamp($2 / 1000.0)`,
        [wall0, wall1],
      )
    ).rows.map((r) => r.ms);

    const ok = samples.filter((s) => s.status === 'ok');
    const lat = ok.map((s) => s.latencyMs);
    const wallS = (doneAt - t0) / 1000;
    const record = {
      label, ratePerMin: rate, seconds: Math.round((sendEnd - t0) / 1000), sent: samples.length,
      ok: ok.length, rejected: samples.filter((s) => s.status === 'rejected').length,
      failed: samples.filter((s) => s.status === 'failed' || s.status === 'timeout').length,
      directFraction: ok.length ? ok.filter((s) => s.direct).length / ok.length : null,
      latencyMs: { p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99), max: Math.max(0, ...lat), mean: mean(lat) },
      serverSideLatencyMs: { n: srv.length, p50: percentile(srv, 50), p95: percentile(srv, 95), max: Math.max(0, ...srv) },
      p95Under5s: percentile(lat, 95) < 5000,
      pollMs,
      clock,
      achievedPerMin: (ok.length / wallS) * 60,
      drainAfterLastArrivalS: (doneAt - sendEnd) / 1000,
      maxQueueDepth: maxDepth,
      cpuUtilisation: cpu0 !== null && cpu1 !== null && Number.isFinite(cpuQuota) ? (cpu1 - cpu0) / (wallS * cpuQuota) : null,
      generatorLateMsMax: Math.round(lateMs),
    };
    appendFileSync(outFile, JSON.stringify(record) + '\n');
    const f = (n: number): string => (n / 1000).toFixed(2);
    console.log(
      `rate=${String(rate).padStart(3)}/min n=${record.sent} ok=${record.ok} 429=${record.rejected} fail=${record.failed} ` +
        `direct=${record.directFraction === null ? 'n/a' : (record.directFraction * 100).toFixed(0) + '%'} ` +
        `p50=${f(record.latencyMs.p50)}s p95=${f(record.latencyMs.p95)}s p99=${f(record.latencyMs.p99)}s max=${f(record.latencyMs.max)}s ` +
        `srvP95=${f(record.serverSideLatencyMs.p95)}s p95<5s=${record.p95Under5s} thr=${record.achievedPerMin.toFixed(0)}/min maxDepth=${record.maxQueueDepth} ` +
        `cpu=${record.cpuUtilisation === null ? 'n/a' : (record.cpuUtilisation * 100).toFixed(0) + '%'} lateMax=${record.generatorLateMsMax}ms`,
    );
    await idle();
    await sleep(2000);
  }
} finally {
  await stack.stop();
}
