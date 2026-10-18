// Burst-and-drain: the assignment's stated peak (1,000 singles/min + 10 bulk requests/min x 100
// documents) for T seconds, then nothing. How deep does the queue get, what is rejected, and how
// long does it take to drain? Compares the measured drain with the 09 B.4 queue model.
//
//   docker run --rm --cpus=2 --memory=3g -e PDF_TEST_DATABASE_URL=... tranzact-bench \
//     npx tsx bench/load/burst.ts --seconds 10 --label burst10-cpus2
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { cgroupCpuSeconds, cgroupLimits, percentile } from '../lib.js';
import { LoadClient, poissonOffsets } from './client.js';
import { startClockGuard, warnIfInvalid } from './clock.js';
import { startStack } from './stack.js';

const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: '10' },
    singles: { type: 'string', default: '1000' },
    bulk: { type: 'string', default: '10' },
    'bulk-size': { type: 'string', default: '100' },
    'max-drain-min': { type: 'string', default: '25' },
    label: { type: 'string', default: 'burst' },
    env: { type: 'string', default: '' },
  },
});
const seconds = Number(values.seconds);
const singlesPerMin = Number(values.singles);
const bulkPerMin = Number(values.bulk);
const bulkSize = Number(values['bulk-size']);
const maxDrainMs = Number(values['max-drain-min']) * 60_000;
const label = values.label ?? 'burst';
const outFile = `bench/results/load-${label}.jsonl`;
mkdirSync('bench/results', { recursive: true });

const extraEnv: Record<string, string> = {};
for (const kv of (values.env ?? '').split(',').filter(Boolean)) {
  const [k, v] = kv.split('=');
  if (k && v !== undefined) extraEnv[k] = v;
}
const stack = await startStack({ name: `load_${label.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`, env: extraEnv });
const client = new LoadClient(stack.baseUrl);
const limits = await cgroupLimits();
const rawQuota = limits.cpuMax ? Number(limits.cpuMax.split(' ')[0]) / Number(limits.cpuMax.split(' ')[1]) : NaN;
const quota = rawQuota > 0 ? rawQuota : NaN; // no CFS quota (cpuset only) => utilisation undefined

const depthRow = async (): Promise<{ interactive: number; bulk: number }> => {
  const r = await stack.pool.query<{ lane: string; n: string }>(
    `SELECT lane, count(*) AS n FROM pdf.jobs WHERE status IN ('queued','running') GROUP BY lane`,
  );
  const o = { interactive: 0, bulk: 0 };
  for (const row of r.rows) o[row.lane as 'interactive' | 'bulk'] = Number(row.n);
  return o;
};

let seed = 5_000_000;
try {
  await Promise.all(Array.from({ length: 6 }, () => client.single(seed++)));
  for (let i = 0; i < 100 && (await depthRow()).interactive > 0; i++) await sleep(200);

  const singleAt = poissonOffsets(singlesPerMin, seconds);
  const bulkAt = Array.from({ length: Math.ceil((bulkPerMin * seconds) / 60) }, (_, i) => (i * 60_000) / bulkPerMin);
  type Ev = { at: number; kind: 'single' | 'bulk' };
  const events: Ev[] = [...singleAt.map((at) => ({ at, kind: 'single' as const })), ...bulkAt.map((at) => ({ at, kind: 'bulk' as const }))].sort((a, b) => a.at - b.at);

  const results = { single: new Map<number, number>(), bulk: new Map<number, number>() };
  const submitMs: number[] = [];
  const series: [number, number, number][] = [];
  let sampling = true;
  let peak = 0;
  const doneAtStart = Number((await stack.pool.query(`SELECT count(*) n FROM pdf.jobs WHERE status = 'done' AND attempt > 0`)).rows[0].n);
  const guard = startClockGuard();
  const t0 = performance.now();
  const cpu0 = await cgroupCpuSeconds();
  const sampler = (async () => {
    while (sampling) {
      const d = await depthRow().catch(() => ({ interactive: 0, bulk: 0 }));
      peak = Math.max(peak, d.interactive + d.bulk);
      series.push([Math.round((performance.now() - t0) / 1000), d.interactive, d.bulk]);
      await sleep(1000);
    }
  })();

  let lateMs = 0;
  const inflight: Promise<void>[] = [];
  for (const ev of events) {
    const wait = t0 + ev.at - performance.now();
    if (wait > 0) await sleep(wait);
    else lateMs = Math.max(lateMs, -wait);
    const s0 = performance.now();
    if (ev.kind === 'single') {
      // wait=3000 like a real caller; we do not poll afterwards (latency comes from the DB below).
      inflight.push(client.single(seed++, { poll: false }).then((s) => {
        submitMs.push(performance.now() - s0);
        results.single.set(s.http, (results.single.get(s.http) ?? 0) + 1);
      }));
    } else {
      const base = seed;
      seed += bulkSize;
      inflight.push(client.bulk(base, bulkSize).then((r) => {
        results.bulk.set(r.http, (results.bulk.get(r.http) ?? 0) + 1);
      }));
    }
  }
  await Promise.all(inflight);
  const burstEnd = performance.now();
  const depthAtEnd = await depthRow();
  const cpuBurst = await cgroupCpuSeconds();

  const doneBefore = Number((await stack.pool.query(`SELECT count(*) n FROM pdf.jobs WHERE status = 'done' AND attempt > 0`)).rows[0].n);
  const burstS = (burstEnd - t0) / 1000;
  let drained = false;
  while (performance.now() - burstEnd < maxDrainMs) {
    const d = await depthRow();
    if (d.interactive + d.bulk === 0) { drained = true; break; }
    await sleep(1000);
  }
  const drainEnd = performance.now();
  sampling = false;
  await sampler;
  const doneAfter = Number((await stack.pool.query(`SELECT count(*) n FROM pdf.jobs WHERE status = 'done' AND attempt > 0`)).rows[0].n);

  const lat = async (lane: string): Promise<Record<string, number | null>> => {
    const r = await stack.pool.query<{ s: number }>(
      `SELECT extract(epoch FROM (finished_at - created_at))::float8 AS s FROM pdf.jobs WHERE lane = $1 AND status = 'done' AND attempt > 0`, [lane]);
    const xs = r.rows.map((x) => x.s * 1000);
    return xs.length ? { n: xs.length, p50: percentile(xs, 50), p95: percentile(xs, 95), max: Math.max(...xs) } : { n: 0 };
  };
  const counts = (await stack.pool.query<{ lane: string; status: string; n: string }>(`SELECT lane, status, count(*) n FROM pdf.jobs GROUP BY 1,2`)).rows;
  const bundles = (await stack.pool.query<{ bundle_state: string; n: string }>(`SELECT bundle_state, count(*) n FROM pdf.requests WHERE kind='bulk' GROUP BY 1`)).rows;

  const drainS = (drainEnd - burstEnd) / 1000;
  const completedDuringDrain = doneAfter - doneBefore;
  const mu = drainS > 0 ? (completedDuringDrain / drainS) * 60 : null;
  const record = {
    label, burstSeconds: seconds, ...limits,
    arrivals: { singles: singleAt.length, bulkRequests: bulkAt.length, bulkDocs: bulkAt.length * bulkSize },
    singleSubmitHttp: Object.fromEntries(results.single), bulkSubmitHttp: Object.fromEntries(results.bulk),
    singleSubmitMs: { p50: percentile(submitMs, 50), p95: percentile(submitMs, 95), max: Math.max(0, ...submitMs) },
    peakQueueDepth: peak, depthAtBurstEnd: depthAtEnd,
    drained, drainSecondsAfterBurst: Math.round(drainS),
    // Two rates from DIFFERENT windows, so the comparison below is not circular. (Dividing the
    // end-of-burst backlog by the rate measured during the drain is an identity, not a check.)
    serviceRatePerMinDuringBurst: Math.round((((doneBefore - doneAtStart) / burstS) * 60)),
    serviceRatePerMinDuringDrain: mu === null ? null : Math.round(mu),
    predictedDrainSecondsFromBurstRate:
      doneBefore - doneAtStart > 0 ? Math.round(((depthAtEnd.interactive + depthAtEnd.bulk) / (((doneBefore - doneAtStart) / burstS) * 60)) * 60) : null,
    serverSideLatencyMs: { interactive: await lat('interactive'), bulk: await lat('bulk') },
    jobCounts: counts.map((c) => ({ lane: c.lane, status: c.status, n: Number(c.n) })),
    bulkBundles: bundles.map((b) => ({ state: b.bundle_state, n: Number(b.n) })),
    cpuUtilisationDuringBurst: cpu0 !== null && cpuBurst !== null && Number.isFinite(quota) ? (cpuBurst - cpu0) / (((burstEnd - t0) / 1000) * quota) : null,
    generatorLateMsMax: Math.round(lateMs),
    clock: guard(),
    depthSeries: series,
    logTail: stack.log.filter((l) => /error|crash|failed/i.test(l)).slice(-5),
  };
  appendFileSync(outFile, JSON.stringify(record) + '\n');
  warnIfInvalid(label, record.clock);
  const { depthSeries: _omit, ...printable } = record;
  console.log(JSON.stringify(printable, null, 1));
} finally {
  await stack.stop();
}
