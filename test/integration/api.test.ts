// End-to-end: API + worker + Postgres + local storage, with a fake renderer (no Chromium).
// Real Chromium is covered by test/e2e/real-render.test.ts (runs in Docker).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../../src/api/app.js';
import { type Config, loadConfig } from '../../src/config.js';
import { jsonLogger, silentLogger } from '../../src/log.js';
import { FakeRenderer } from '../../src/render/fake-renderer.js';
import { PermanentRenderError, TransientRenderError } from '../../src/render/renderer.js';
import { invoiceToEnvelope } from '../../src/shared/envelope.js';
import { makeInvoice } from '../../src/shared/fixtures.js';
import { LocalStorage } from '../../src/storage/storage.js';
import { JobNotifier } from '../../src/worker/notifier.js';
import { Worker } from '../../src/worker/worker.js';
import { createTestDb } from './helpers.js';

const TOKEN = 'test-token-test-token';
let pool: pg.Pool;
let dbUrl: string;
let cfg: Config;
let storage: LocalStorage;
let app: FastifyInstance;
let clock = Date.now();
let keyN = 0;
const key = (): string => `idem-key-${++keyN}-${Date.now()}`;

const started: { stop: () => Promise<void> }[] = [];

async function startWorker(opts: { renderer?: FakeRenderer; concurrency?: number } = {}) {
  const renderer = opts.renderer ?? new FakeRenderer();
  const notifier = new JobNotifier(dbUrl, silentLogger);
  await notifier.start();
  const worker = new Worker({
    pool, storage, renderer, notifier, log: process.env['TEST_LOG'] ? jsonLogger() : silentLogger,
    cfg: { ...cfg, WORKER_CONCURRENCY: opts.concurrency ?? 2 },
  });
  worker.start();
  const stop = async (): Promise<void> => {
    await worker.stop();
    await notifier.stop();
  };
  started.push({ stop });
  return { worker, renderer, stop };
}

const mk = (rows: number, seed: number, docId?: string) => invoiceToEnvelope(makeInvoice(rows, seed), docId);
const singleBody = (rows: number, seed: number, customerId = 'cust-1', capturedAt = '2026-10-12T14:32:07+05:30') => ({
  customerId,
  provenance: { capturedAt },
  document: mk(rows, seed).document,
});
const bulkBody = (n: number, seed0: number, customerId = 'cust-1') => ({
  customerId,
  provenance: { capturedAt: '2026-10-12T14:32:07+05:30' },
  documents: Array.from({ length: n }, (_, i) => mk(5, seed0 + i, `bulk-${seed0}-${i}`).document),
});

async function post(app_: FastifyInstance, url: string, body: unknown, idem: string | null = key(), token: string | null = TOKEN) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idem) headers['idempotency-key'] = idem;
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await app_.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
  return { status: res.statusCode, body: res.json() as Record<string, any>, headers: res.headers };
}
async function get(url: string, customer: string | null = 'cust-1', token: string | null = TOKEN) {
  const headers: Record<string, string> = {};
  if (customer) headers['x-customer-id'] = customer;
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await app.inject({ method: 'GET', url, headers });
  return { status: res.statusCode, body: res.body, json: () => res.json() as Record<string, any>, headers: res.headers, raw: res.rawPayload };
}
const pathOf = (u: string): string => {
  const x = new URL(u);
  return x.pathname + x.search;
};
async function download(url: string, range?: string) {
  const res = await app.inject({ method: 'GET', url: pathOf(url), headers: range ? { range } : {} });
  return { status: res.statusCode, raw: res.rawPayload, headers: res.headers };
}
async function pollJob(id: string, until: (j: Record<string, any>) => boolean, timeoutMs = 10_000, customer = 'cust-1') {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const j = (await get(`/v1/jobs/${id}`, customer)).json();
    if (until(j) || Date.now() > end) return j;
    await sleep(30);
  }
}

before(async () => {
  ({ pool, url: dbUrl } = await createTestDb('api'));
  storage = new LocalStorage(mkdtempSync(join(tmpdir(), 'pdf-api-')), 'http://test', 'url-signing-secret-1234', () => clock);
  cfg = loadConfig({
    DATABASE_URL: dbUrl, URL_SIGNING_SECRET: 'url-signing-secret-1234', SERVICE_TOKEN: TOKEN,
    WORKER_CONCURRENCY: '2',
    POLL_INTERVAL_MS: '5000', // long on purpose: prompt pickup must come from LISTEN/NOTIFY
    SWEEP_INTERVAL_MS: '1000',
    EXCLUSIVE_ROWS: '8', MAX_ROWS: '20',
    DEPTH_BULK_REJECT: '100', DEPTH_HARD_CAP: '1000',
  });
  app = buildApp({ pool, storage, cfg, localStorage: storage });
});
afterEach(async () => {
  while (started.length) await started.pop()!.stop();
  clock = Date.now();
  await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
  await pool.query('TRUNCATE pdf.requests, pdf.document_ledger, pdf.documents CASCADE');
  await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
});
after(async () => {
  await app.close();
  await pool.end();
});

describe('auth and ops', () => {
  it('rejects missing or wrong tokens; health is public', async () => {
    assert.equal((await post(app, '/v1/documents:render', singleBody(5, 1), key(), null)).status, 401);
    assert.equal((await post(app, '/v1/documents:render', singleBody(5, 1), key(), 'wrong-token-wrong-token')).status, 401);
    assert.equal((await get('/v1/jobs/00000000-0000-0000-0000-000000000000', 'c', null)).status, 401);
    assert.equal((await get('/healthz', null, null)).status, 200);
    assert.equal((await get('/readyz', null, null)).status, 200);
  });
  it('exposes queue depth and failure counts', async () => {
    const m = await get('/metrics', null, null);
    assert.equal(m.status, 200);
    assert.match(m.body, /pdf_queue_depth\{lane="interactive"\} 0/);
    assert.match(m.body, /pdf_jobs_failed_1h 0/);
  });
});

describe('validation', () => {
  it('rejects bad requests before touching the queue', async () => {
    assert.equal((await post(app, '/v1/documents:render', singleBody(5, 1), null)).status, 400, 'missing idempotency key');
    assert.equal((await post(app, '/v1/documents:render', { nope: true })).status, 400);
    const big = await post(app, '/v1/documents:render?wait=0', singleBody(25, 2));
    assert.equal(big.status, 422);
    assert.equal(big.body['error'], 'document_too_large');
    assert.match(big.body['message'], /25 line items.*limit is 20/);

    const bad = singleBody(5, 3);
    (bad.document.data as any).items[0].qty = 'many';
    const inv = await post(app, '/v1/documents:render?wait=0', bad);
    assert.equal(inv.status, 422);
    assert.equal(inv.body['error'], 'invalid_document');

    const po = singleBody(5, 4);
    const res = await post(app, '/v1/documents:render?wait=0', { ...po, document: { ...po.document, documentType: 'purchase_order' } });
    assert.equal(res.status, 422);
    assert.equal(res.body['error'], 'unsupported_document_type');

    const tpl = await post(app, '/v1/documents:render?wait=0', { ...po, document: { ...po.document, templateVersion: 'invoice-gst@9.9.9' } });
    assert.equal(tpl.body['error'], 'unsupported_template_version');
    assert.equal((await pool.query('SELECT count(*)::int n FROM pdf.requests')).rows[0].n, 0, 'nothing may be enqueued');
  });
});

describe('single document', () => {
  it('renders, stores, records the ledger, and serves a download whose hash matches', async () => {
    await startWorker();
    const t0 = Date.now();
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 10));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(Date.now() - t0 < 2500, 'NOTIFY should wake the worker well before the 5 s poll');
    assert.equal(res.body['status'], 'ready');
    const f = await download(res.body['downloadUrl']);
    assert.equal(f.status, 200);
    assert.equal(f.headers['content-type'], 'application/pdf');
    assert.equal(Buffer.from(f.raw).subarray(0, 5).toString(), '%PDF-');
    const doc = (await pool.query('SELECT sha256, byte_size FROM pdf.documents WHERE id = $1', [res.body['documentId']])).rows[0];
    assert.equal(createHash('sha256').update(f.raw).digest('hex'), doc.sha256, 'served bytes must match the ledgered hash');
    assert.equal(Number(doc.byte_size), f.raw.length);
    assert.equal((await pool.query('SELECT pdf.verify_ledger() v')).rows[0].v, null);
    assert.equal((await pool.query('SELECT count(*)::int n FROM pdf.document_ledger')).rows[0].n, 1);
  });

  it('serves identical content from cache even when the capture time differs', async () => {
    const { renderer } = await startWorker();
    const a = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 11, 'cust-1', '2026-10-12T14:32:07+05:30'));
    const b = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 11, 'cust-1', '2026-11-01T09:00:00+05:30'));
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body['documentId'], b.body['documentId']);
    assert.equal(renderer.rendered, 1, 'second request must not render');
  });

  it('replays an idempotent retry and rejects a reused key with a different body', async () => {
    const { renderer } = await startWorker();
    const k = key();
    const a = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 12), k);
    const b = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 12), k);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body['documentId'], b.body['documentId']);
    assert.equal((await pool.query('SELECT count(*)::int n FROM pdf.requests')).rows[0].n, 1);
    assert.equal(renderer.rendered, 1);
    const c = await post(app, '/v1/documents:render?wait=0', singleBody(5, 13), k);
    assert.equal(c.status, 409);
    assert.equal(c.body['error'], 'idempotency_key_reuse');
  });

  it('answers 202 when the render outlasts the wait, then completes via polling', async () => {
    await startWorker({ renderer: new FakeRenderer({ delayMs: 600 }) });
    const res = await post(app, '/v1/documents:render?wait=0', singleBody(5, 14));
    assert.equal(res.status, 202);
    assert.equal(res.body['status'], 'accepted');
    const j = await pollJob(res.body['requestId'], (x) => x['status'] === 'done');
    assert.equal(j['status'], 'done');
    assert.equal((await download(j['jobs'][0]['downloadUrl'])).status, 200);
  });

  it('a permanent render failure is reported with its code, not retried', async () => {
    const renderer = new FakeRenderer({ beforeRender: () => { throw new PermanentRenderError('invalid_document', 'bad row 3'); } });
    await startWorker({ renderer });
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 15));
    assert.equal(res.status, 422);
    assert.equal(res.body['error'], 'invalid_document');
    assert.equal(renderer.rendered, 1);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM pdf.jobs WHERE status='permanent_failed'`)).rows[0].n, 1);
  });

  it('a transient failure is retried and then succeeds', async () => {
    const renderer = new FakeRenderer({ beforeRender: (n) => { if (n === 1) throw new TransientRenderError('render_failed', 'chromium crashed'); } });
    await startWorker({ renderer });
    const res = await post(app, '/v1/documents:render?wait=0', singleBody(5, 16));
    const j = await pollJob(res.body['requestId'], (x) => x['status'] === 'done', 15_000);
    assert.equal(j['status'], 'done');
    const job = (await pool.query('SELECT attempt, strategy FROM pdf.jobs')).rows[0];
    assert.equal(job.attempt, 2);
    assert.equal(job.strategy, 'chunked', 'the retry moved down the degradation ladder');
  });

  it('marks large documents exclusive', async () => {
    await startWorker();
    await post(app, '/v1/documents:render?wait=3000', singleBody(9, 17)); // EXCLUSIVE_ROWS=8
    await post(app, '/v1/documents:render?wait=3000', singleBody(5, 18));
    const rows = (await pool.query('SELECT complexity_score s, exclusive e FROM pdf.jobs ORDER BY complexity_score')).rows;
    assert.deepEqual(rows.map((r) => [r.s, r.e]), [[5, false], [9, true]]);
  });

  it('refuses a corrupted snapshot instead of rendering it', async () => {
    const body = singleBody(5, 19);
    const w = await startWorker();
    await w.stop(); // enqueue without a worker, then tamper
    started.pop();
    const res = await post(app, '/v1/documents:render?wait=0', body);
    assert.equal(res.status, 202);
    const { contentHash } = (await pool.query('SELECT content_hash AS "contentHash" FROM pdf.jobs')).rows[0];
    const { snapshotKey } = await import('../../src/storage/storage.js');
    const snap = JSON.parse(Buffer.from(await storage.get(snapshotKey(contentHash))).toString());
    snap.data.invoiceNo = 'TAMPERED';
    await storage.put(snapshotKey(contentHash), Buffer.from(JSON.stringify(snap)));
    await startWorker();
    const j = await pollJob(res.body['requestId'], (x) => x['status'] === 'failed');
    assert.equal(j['status'], 'failed');
    assert.equal(j['jobs'][0]['errorCode'], 'snapshot_corrupt');
  });
});

describe('bulk', () => {
  it('reports progress, finishes, and makes every document downloadable', async () => {
    await startWorker({ renderer: new FakeRenderer({ delayMs: 60 }) });
    for (let i = 0; i < 3; i++) await post(app, '/v1/documents:render?wait=3000', singleBody(5, 100 + i)); // ETA history
    const res = await post(app, '/v1/jobs', bulkBody(10, 200));
    assert.equal(res.status, 202);
    assert.equal(typeof res.body['etaSeconds'], 'number', 'ETA should come from observed render times');

    const seen = new Set<string>();
    let sawPartial = false;
    const j = await pollJob(res.body['requestId'], (x) => {
      seen.add(x['status']);
      if (x['counts']['done'] > 0 && x['counts']['done'] < x['total']) sawPartial = true;
      return x['status'] === 'done';
    });
    assert.equal(j['status'], 'done');
    assert.ok(sawPartial, 'progress must be observable mid-flight');
    assert.deepEqual(j['counts'], { queued: 0, running: 0, done: 10, permanentFailed: 0 });
    assert.equal(j['jobs'].length, 10);
    for (const job of j['jobs']) {
      assert.equal(job['status'], 'done');
      assert.equal((await download(job['downloadUrl'])).status, 200);
    }
    assert.equal(j['etaSeconds'], 0);
  });

  it('lets an interactive request overtake a queued bulk', async () => {
    await startWorker({ renderer: new FakeRenderer({ delayMs: 150 }), concurrency: 1 });
    const bulk = await post(app, '/v1/jobs', bulkBody(8, 300));
    await sleep(100); // the first bulk document is now rendering
    const t0 = Date.now();
    const single = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 301));
    assert.equal(single.status, 200);
    assert.ok(Date.now() - t0 < 1000, 'interactive waited for the whole bulk');
    const b = (await get(`/v1/jobs/${bulk.body['requestId']}`)).json();
    assert.ok(b['counts']['done'] <= 3, `bulk had already done ${b['counts']['done']}/8`);
    assert.notEqual(b['status'], 'done');
  });

  it('rejects a bulk up front, naming the document, when any document is invalid', async () => {
    const body = bulkBody(4, 400);
    (body.documents[2]!.data as any).amountInWords = 'x'.repeat(301);
    const rejected = await post(app, '/v1/jobs', body);
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body['docId'], 'bulk-400-2');
    assert.equal((await pool.query('SELECT count(*)::int n FROM pdf.requests')).rows[0].n, 0, 'all-or-nothing at submit');
  });

  it('keeps going when one document fails permanently at render time: partial success', async () => {
    const renderer = new FakeRenderer({
      beforeRender: (n) => { if (n === 3) throw new PermanentRenderError('invalid_document', 'row 7 is unrenderable'); },
    });
    await startWorker({ renderer });
    const res = await post(app, '/v1/jobs', bulkBody(6, 410));
    const j = await pollJob(res.body['requestId'], (x) => x['counts']['queued'] + x['counts']['running'] === 0);
    assert.equal(j['status'], 'partial');
    assert.deepEqual(j['counts'], { queued: 0, running: 0, done: 5, permanentFailed: 1 });
    const failed = j['jobs'].filter((x: any) => x['status'] === 'permanent_failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0]['errorCode'], 'invalid_document');
    assert.equal(failed[0]['downloadUrl'], null);
    assert.equal(j['jobs'].filter((x: any) => x['downloadUrl']).length, 5, 'the other five are downloadable');
  });
});

describe('admission control', () => {
  it('sheds bulk first, keeps accepting singles, then refuses everything at the hard cap', async () => {
    const tight = { ...cfg, DEPTH_BULK_REJECT: 3, DEPTH_HARD_CAP: 6 };
    const a = buildApp({ pool, storage, cfg: tight, localStorage: storage });
    for (let i = 0; i < 3; i++) assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 500 + i))).status, 202);
    const bulk = await post(a, '/v1/jobs', bulkBody(2, 510));
    assert.equal(bulk.status, 429);
    assert.equal(bulk.body['scope'], 'bulk');
    assert.ok(Number(bulk.headers['retry-after']) >= 5);
    for (let i = 0; i < 3; i++) assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 520 + i))).status, 202, 'singles still accepted');
    const over = await post(a, '/v1/documents:render?wait=0', singleBody(5, 530));
    assert.equal(over.status, 429);
    assert.equal(over.body['scope'], 'all');
    await a.close();
  });

  it('caps one customer without affecting another', async () => {
    const tight = { ...cfg, PER_CUSTOMER_MAX_ACTIVE: 2 };
    const a = buildApp({ pool, storage, cfg: tight, localStorage: storage });
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 600))).status, 202);
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 601))).status, 202);
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 602))).status, 429);
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 603, 'cust-2'))).status, 202);
    await a.close();
  });

  it('an idempotent retry still gets its answer while the service is busy', async () => {
    const tight = { ...cfg, DEPTH_HARD_CAP: 1 };
    const a = buildApp({ pool, storage, cfg: tight, localStorage: storage });
    const k = key();
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 610), k)).status, 202);
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 611))).status, 429, 'a new request is refused');
    assert.equal((await post(a, '/v1/documents:render?wait=0', singleBody(5, 610), k)).status, 202, 'the retry is not');
    await a.close();
  });
});

describe('access control and downloads', () => {
  it('hides another customer\'s requests and documents', async () => {
    await startWorker();
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 700));
    const rid = (await pool.query('SELECT id FROM pdf.requests')).rows[0].id as string;
    assert.equal((await get(`/v1/jobs/${rid}`, 'cust-1')).status, 200);
    assert.equal((await get(`/v1/jobs/${rid}`, 'cust-2')).status, 404);
    assert.equal((await get(`/v1/jobs/${rid}`, null)).status, 400);
    assert.equal((await get(`/v1/jobs/not-a-uuid`, 'cust-1')).status, 404);
    const docId = res.body['documentId'];
    assert.equal((await get(`/v1/documents/${docId}/download`, 'cust-2')).status, 404);
    const ok = await get(`/v1/documents/${docId}/download`, 'cust-1');
    assert.equal(ok.status, 302);
    assert.match(String(ok.headers['location']), /^http:\/\/test\/v1\/files\/documents\//);
  });

  it('supports resumable downloads and rejects forged or expired URLs', async () => {
    await startWorker();
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 710));
    const url: string = res.body['downloadUrl'];
    const full = await download(url);
    const size = full.raw.length;
    assert.ok(size > 100);

    // Resume: fetch in three Range pieces and reassemble.
    const a = await download(url, 'bytes=0-39');
    assert.equal(a.status, 206);
    assert.equal(a.headers['content-range'], `bytes 0-39/${size}`);
    const b = await download(url, 'bytes=40-99');
    const c = await download(url, `bytes=100-`);
    assert.deepEqual(Buffer.concat([a.raw, b.raw, c.raw]), full.raw);
    assert.deepEqual((await download(url, 'bytes=-5')).raw, full.raw.subarray(size - 5));
    assert.equal((await download(url, 'bytes=99999999-')).status, 416);

    const forged = url.replace(/sig=[0-9a-f]{4}/, 'sig=0000');
    assert.equal((await download(forged)).status, 403);
    const other = pathOf(url).replace(/documents\/[^?]+/, 'snapshots/ab/abcdef.json');
    assert.equal((await app.inject({ method: 'GET', url: other })).statusCode, 403, 'a signature is bound to its key');

    clock += (cfg.PRESIGN_TTL_SECONDS + 1) * 1000;
    assert.equal((await download(url)).status, 403, 'expired');
  });
});
