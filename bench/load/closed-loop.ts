// Closed-loop throughput: keep a standing backlog so the renderer never idles, and count how many
// PDFs complete in a steady-state window. Used by the containment experiment to measure the
// renderer's throughput with and without a CPU hog competing for the same CPUs.
//
//   docker run --rm --cpuset-cpus=0,1 --cpu-shares=205 ... tranzact-bench \
//     npx tsx bench/load/closed-loop.ts --seconds 40 --label cl-alone
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { LoadClient } from './client.js';
import { startClockGuard, warnIfInvalid } from './clock.js';
import { startStack } from './stack.js';

const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: '40' },
    warmup: { type: 'string', default: '10' },
    outstanding: { type: 'string', default: '40' },
    workers: { type: 'string', default: '2' },
    label: { type: 'string', default: 'closed' },
  },
});
const seconds = Number(values.seconds);
const warmup = Number(values.warmup);
const K = Number(values.outstanding);
const label = values.label ?? 'closed';
mkdirSync('bench/results', { recursive: true });

const stack = await startStack({ name: `load_${label.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`, env: { WORKER_CONCURRENCY: values.workers ?? '2' } });
const client = new LoadClient(stack.baseUrl);
const depth = async (): Promise<number> =>
  Number((await stack.pool.query(`SELECT count(*) n FROM pdf.jobs WHERE status IN ('queued','running')`)).rows[0].n);

let seed = 9_000_000;
try {
  await Promise.all(Array.from({ length: 4 }, () => client.single(seed++)));
  const guard = startClockGuard();
  const start = Date.now();
  const windowStart = start + warmup * 1000;
  const windowEnd = windowStart + seconds * 1000;
  while (Date.now() < windowEnd) {
    const d = await depth();
    for (let i = d; i < K; i++) void client.single(seed++, { poll: false, waitMs: 0 });
    await sleep(100);
  }
  const n = Number(
    (await stack.pool.query(
      `SELECT count(*) n FROM pdf.jobs WHERE status = 'done' AND attempt > 0
         AND finished_at >= to_timestamp($1 / 1000.0) AND finished_at < to_timestamp($2 / 1000.0)`,
      [windowStart, windowEnd],
    )).rows[0].n,
  );
  const clock = guard();
  warnIfInvalid(label, clock);
  const result = { label, outstanding: K, workers: values.workers, windowStart, windowEnd, seconds, completed: n, perMin: Math.round((n / seconds) * 60), clock };
  appendFileSync(`bench/results/load-${label}.jsonl`, JSON.stringify(result) + '\n');
  console.log('RESULT ' + JSON.stringify(result));
} finally {
  await stack.stop();
}
