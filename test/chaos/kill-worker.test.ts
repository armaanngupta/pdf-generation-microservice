// Chaos: SIGKILL the worker in the middle of a bulk. Runs the REAL processes (API + worker as
// separate Node processes, real Chromium) inside Docker:
//   docker run --rm --cpus=2 --memory=3g -e PDF_TEST_DATABASE_URL=... tranzact-bench \
//     npx tsx --test test/chaos/kill-worker.test.ts
// Claim under test (05 chaos test 1, 09 §D.1): a killed worker loses at most the documents it was
// rendering; the bulk still completes and its bundle is published.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LoadClient } from '../../bench/load/client.js';
import { type Stack, countChromeBrowsers, countProcesses, startStack } from '../../bench/load/stack.js';

const TOTAL = 60;
let stack: Stack & { log: string[] };
let client: LoadClient;

before(async () => {
  stack = await startStack({
    name: 'chaos_kill',
    env: { WORKER_CONCURRENCY: '2', LEASE_SECONDS: '8', SWEEP_INTERVAL_MS: '1000', POLL_INTERVAL_MS: '300', BUNDLE_RETRY_SECONDS: '1' },
  });
  client = new LoadClient(stack.baseUrl);
});
after(async () => {
  await stack.stop();
});

const q = async <T = Record<string, any>>(sql: string): Promise<T[]> => (await stack.pool.query(sql)).rows as T[];

describe('SIGKILL the worker mid-bulk', () => {
  it('the bulk still completes, nothing is lost, the bundle is published', async () => {
    await client.single(1); // warm the browsers
    const sub = await client.bulk(100, TOTAL);
    assert.equal(sub.http, 202);

    // Let it get roughly a third of the way, then kill the worker outright (no shutdown hooks).
    for (;;) {
      const done = Number((await q(`SELECT count(*) n FROM pdf.jobs WHERE status='done' AND doc_id LIKE 'b100-%'`))[0]!['n']);
      if (done >= TOTAL / 3) break;
      await sleep(100);
    }
    const victim = stack.workers[0]!;
    const doneAtKill = Number((await q(`SELECT count(*) n FROM pdf.jobs WHERE status='done' AND doc_id LIKE 'b100-%'`))[0]!['n']);
    const runningAtKill = Number((await q(`SELECT count(*) n FROM pdf.jobs WHERE status='running'`))[0]!['n']);
    const tKill = performance.now();
    victim.kill('SIGKILL');
    await sleep(1500);
    const orphansAfterKill = await countChromeBrowsers();
    console.log(`METRIC killed worker with ${doneAtKill}/${TOTAL} done, ${runningAtKill} running; Chromium browsers still alive 1.5 s later: ${orphansAfterKill} (0 = they died with their parent)`);

    // The whole box is now "restarted" the way systemd would: a new worker comes up.
    await stack.startWorker({ WORKER_CONCURRENCY: '2', LEASE_SECONDS: '8', SWEEP_INTERVAL_MS: '1000', POLL_INTERVAL_MS: '300', BUNDLE_RETRY_SECONDS: '1' });

    let bundle = 'none';
    for (let i = 0; i < 600; i++) {
      const r = await q(`SELECT bundle_state FROM pdf.requests WHERE id = '${sub.requestId}'`);
      bundle = String(r[0]!['bundle_state']);
      if (bundle === 'ready' || bundle === 'failed') break;
      await sleep(200);
    }
    const recoveryS = (performance.now() - tKill) / 1000;

    const counts = Object.fromEntries((await q(`SELECT status, count(*)::int n FROM pdf.jobs WHERE doc_id LIKE 'b100-%' GROUP BY 1`)).map((r) => [r['status'], r['n']]));
    const retried = Number((await q(`SELECT count(*) n FROM pdf.jobs WHERE doc_id LIKE 'b100-%' AND attempt > 1`))[0]!['n']);
    const inBundle = Number((await q(`SELECT coalesce(sum(jsonb_array_length(entries)),0) n FROM pdf.bundle_parts WHERE request_id = '${sub.requestId}'`))[0]!['n']);
    const chromeAfter = await countProcesses('chrome');
    console.log(`METRIC recovered in ${recoveryS.toFixed(1)} s: jobs ${JSON.stringify(counts)}, retried ${retried}, bundle ${bundle} with ${inBundle} PDFs; chrome processes now ${chromeAfter}`);

    assert.equal(bundle, 'ready');
    assert.deepEqual(counts, { done: TOTAL }, 'every document must finish; none may be lost or failed');
    assert.equal(inBundle, TOTAL, 'the bundle must contain every document');
    assert.ok(retried <= 2, `only the documents in flight at the kill (<= concurrency) may be retried, got ${retried}`);
  });

  it('leaves no orphaned Chromium processes behind once the replacement worker is running', async () => {
    // Chromium children of a SIGKILLed worker are not killed with it. Production restarts the whole
    // unit (systemd KillMode=control-group reaps the cgroup); this asserts the service itself does
    // not depend on that. Compare against the live workers' own browsers (2 slots => <= ~2 browsers).
    await sleep(2000);
    const chrome = await countProcesses('chrome');
    // A running Chromium is a tree (browser + zygote + gpu + renderers); count BROWSER main processes only.
    const roots = await countChromeBrowsers();
    console.log(`METRIC chrome processes: ${chrome}; Chromium browser main processes: ${roots}`);
    assert.ok(roots <= 2, `expected at most the live worker's 2 browsers, found ${roots} (orphans from the killed worker?)`);
  });
});
