// Phase 1 sweep runner. Run inside Docker with --cpus=N; never quote host numbers.
//
//   docker run --rm --cpus=1 --memory=4g tranzact-bench \
//     npx tsx bench/run.ts --rows 5,25,100,500 --concurrency 1,2 --label cpus1
//
// Two separate passes per cell so the memory sampler's own CPU cost never inflates C:
//   timed pass  -> W (wall-clock per render), C (cgroup CPU-seconds per render), throughput
//   memory pass -> peak/baseline PSS and RSS with the 50 ms sampler running
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PDFDocument } from 'pdf-lib';
import type { Browser } from 'puppeteer';
import { makeInvoice } from '../src/shared/fixtures.js';
import {
  MemSampler,
  cgroupCpuSeconds,
  cgroupLimits,
  cgroupOomKills,
  launchBrowser,
  mean,
  percentile,
  renderOnce,
  sampleMem,
  sleep,
} from './lib.js';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '5,25,50,100,200,350,500,750,1000,1500' },
    concurrency: { type: 'string', default: '1,2' },
    reps: { type: 'string', default: '5' },
    'mem-reps': { type: 'string', default: '3' },
    'timeout-ms': { type: 'string', default: '180000' },
    'disable-dev-shm': { type: 'boolean', default: false },
    cold: { type: 'boolean', default: false },
    label: { type: 'string', default: 'run' },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  console.log('usage: tsx bench/run.ts [--rows a,b] [--concurrency 1,2] [--reps 5] [--mem-reps 3]');
  console.log('       [--disable-dev-shm] [--cold] [--timeout-ms N] [--label name]');
  process.exit(0);
}

const nums = (s: string): number[] => s.split(',').map((x) => Number(x.trim())).filter((n) => n > 0);
const rowsList = nums(values.rows ?? '');
const kList = nums(values.concurrency ?? '');
const reps = Number(values.reps);
const memReps = Number(values['mem-reps']);
const timeoutMs = Number(values['timeout-ms']);
const disableDevShm = values['disable-dev-shm'] === true;
const cold = values.cold === true;
const label = values.label ?? 'run';

mkdirSync('bench/results', { recursive: true });
const outFile = `bench/results/${label}.jsonl`;

async function pool(k: number): Promise<Browser[]> {
  return Promise.all(Array.from({ length: k }, () => launchBrowser({ disableDevShm })));
}
async function closeAll(bs: Browser[]): Promise<void> {
  await Promise.all(bs.map((b) => b.close().catch(() => undefined)));
}

async function runBatch(
  browsers: Browser[],
  k: number,
  rows: number,
): Promise<{ results: Awaited<ReturnType<typeof renderOnce>>[]; batchMs: number }> {
  const invoice = makeInvoice(rows);
  const t0 = performance.now();
  const results = await Promise.all(
    Array.from({ length: k }, async (_, i) => {
      if (cold) {
        const b = await launchBrowser({ disableDevShm });
        try {
          return await renderOnce(b, invoice, timeoutMs);
        } finally {
          await b.close().catch(() => undefined);
        }
      }
      const b = browsers[i];
      if (!b) throw new Error('browser pool too small');
      return renderOnce(b, invoice, timeoutMs);
    }),
  );
  return { results, batchMs: performance.now() - t0 };
}

async function cell(rows: number, k: number): Promise<void> {
  let browsers = cold ? [] : await pool(k);
  // Warm-up: not recorded. Primes font cache, JIT, and (warm mode) the browser.
  await runBatch(browsers, k, 5);

  const wallMs: number[] = [];
  const cpuPerRender: number[] = [];
  const batchMsList: number[] = [];
  const errors: string[] = [];
  let ok = 0;
  let fail = 0;
  let pdfBytes = 0;
  let sample: Uint8Array | undefined;
  const oom0 = await cgroupOomKills();

  for (let r = 0; r < reps; r++) {
    const cpu0 = await cgroupCpuSeconds();
    const { results, batchMs } = await runBatch(browsers, k, rows);
    await sleep(150); // let Chromium finish background teardown work before reading CPU
    const cpu1 = await cgroupCpuSeconds();
    const good = results.filter((x) => x.ok);
    ok += good.length;
    fail += results.length - good.length;
    for (const x of results) {
      if (x.ok) {
        wallMs.push(x.wallMs);
        pdfBytes = x.bytes?.length ?? pdfBytes;
        sample ??= x.bytes;
      } else if (x.error) errors.push(x.error.slice(0, 200));
    }
    if (cpu0 !== null && cpu1 !== null && good.length === k) cpuPerRender.push((cpu1 - cpu0) / k);
    if (good.length === k) batchMsList.push(batchMs);
    if (results.some((x) => !x.ok) && !cold) {
      await closeAll(browsers); // a crashed browser must not poison later reps
      browsers = await pool(k);
    }
  }
  const oomDelta = (await cgroupOomKills()) !== null && oom0 !== null ? ((await cgroupOomKills()) ?? 0) - oom0 : null;

  // Memory pass
  let baselinePssKb = 0;
  let peakPssKb = 0;
  let peakRssKb = 0;
  for (let r = 0; r < memReps; r++) {
    await sleep(200);
    const base = await sampleMem();
    const sampler = new MemSampler();
    sampler.start(50);
    await runBatch(browsers, k, rows);
    await sampler.stop();
    baselinePssKb = Math.max(baselinePssKb, base.pssKb);
    peakPssKb = Math.max(peakPssKb, sampler.peakPssKb);
    peakRssKb = Math.max(peakRssKb, sampler.peakRssKb);
  }

  let pages: number | null = null;
  if (sample) pages = (await PDFDocument.load(sample, { updateMetadata: false })).getPageCount();

  const meanBatchS = mean(batchMsList) / 1000;
  const record = {
    label,
    rows,
    k,
    disableDevShm,
    cold,
    reps,
    ok,
    fail,
    errors: [...new Set(errors)].slice(0, 3),
    oomKillsDelta: oomDelta,
    wallMs: { p50: percentile(wallMs, 50), p95: percentile(wallMs, 95), max: Math.max(...wallMs, 0) },
    cpuSecPerRender: { mean: mean(cpuPerRender), p50: percentile(cpuPerRender, 50), n: cpuPerRender.length },
    throughputPerMin: Number.isFinite(meanBatchS) ? (k / meanBatchS) * 60 : null,
    pdfKb: Math.round(pdfBytes / 1024),
    pages,
    memMb: {
      baselinePss: Math.round(baselinePssKb / 1024),
      peakPss: Math.round(peakPssKb / 1024),
      peakRss: Math.round(peakRssKb / 1024),
      incrPssPerRender: Math.round((peakPssKb - baselinePssKb) / 1024 / k),
    },
  };
  appendFileSync(outFile, JSON.stringify(record) + '\n');
  const f = (n: number, d = 2): string => (Number.isFinite(n) ? n.toFixed(d) : 'n/a');
  console.log(
    `rows=${String(rows).padStart(4)} k=${k} ok=${ok}/${ok + fail} ` +
      `W p50=${f(record.wallMs.p50 / 1000)}s p95=${f(record.wallMs.p95 / 1000)}s ` +
      `C=${f(record.cpuSecPerRender.mean)}s thr=${f(record.throughputPerMin ?? NaN, 1)}/min ` +
      `pdf=${record.pdfKb}KB pages=${pages ?? '?'} ` +
      `incrPSS/render=${record.memMb.incrPssPerRender}MB peakPSS=${record.memMb.peakPss}MB peakRSS=${record.memMb.peakRss}MB` +
      (fail ? ` FAILS=${JSON.stringify(record.errors)}` : ''),
  );
  await closeAll(browsers);
}

const probe = await launchBrowser({ disableDevShm });
const chromeVersion = await probe.version();
await probe.close();
const limits = await cgroupLimits();
const header = { label, chromeVersion, node: process.version, ...limits, disableDevShm, cold, reps, memReps };
appendFileSync(outFile, JSON.stringify({ header }) + '\n');
console.log('env:', JSON.stringify(header));

for (const rows of rowsList) {
  for (const k of kList) {
    await cell(rows, k);
  }
}
