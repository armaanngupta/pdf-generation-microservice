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
import { invoiceToEnvelope, purchaseOrderToEnvelope } from '../../src/shared/envelope.js';
import { claimBundle } from '../../src/db/repo.js';
import { makeInvoice, makePurchaseOrder } from '../../src/shared/fixtures.js';
import { LocalStorage } from '../../src/storage/storage.js';
import { JobNotifier } from '../../src/worker/notifier.js';
import { Worker } from '../../src/worker/worker.js';
import { crc32 } from 'node:zlib';
import { readZip } from '../zip-reader.js';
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

async function startWorker(opts: { renderer?: FakeRenderer; concurrency?: number; cfg?: Partial<Config> } = {}) {
  const renderer = opts.renderer ?? new FakeRenderer();
  const notifier = new JobNotifier(dbUrl, silentLogger);
  await notifier.start();
  const worker = new Worker({
    pool, storage, renderer, notifier, log: process.env['TEST_LOG'] ? jsonLogger() : silentLogger,
    cfg: { ...cfg, WORKER_CONCURRENCY: opts.concurrency ?? 2, ...opts.cfg },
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
    // Invoice data labelled as a purchase order but still carrying the invoice template version:
    const res = await post(app, '/v1/documents:render?wait=0', { ...po, document: { ...po.document, documentType: 'purchase_order' } });
    assert.equal(res.status, 422);
    assert.equal(res.body['error'], 'unsupported_template_version');
    // ...and with a PO template version the invoice data no longer fits, naming the field:
    const res2 = await post(app, '/v1/documents:render?wait=0', {
      ...po, document: { ...po.document, documentType: 'purchase_order', templateVersion: 'purchase-order@0.1.0' },
    });
    assert.equal(res2.status, 422);
    assert.equal(res2.body['error'], 'invalid_document');
    assert.match(res2.body['message'], /purchase_order data at poNo/);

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

describe('bundles', () => {
  const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
  const bundleSettled = (j: Record<string, any>): boolean => ['ready', 'unavailable', 'failed'].includes(j['bundle']?.state);
  const quick: Partial<Config> = { POLL_INTERVAL_MS: 100 };
  const prov = { capturedAt: '2026-10-12T14:32:07+05:30' };
  const pad = (i: number): string => String(i + 1).padStart(3, '0');

  it('zips every document of a bulk, byte-identical to the individual PDFs', async () => {
    await startWorker();
    const res = await post(app, '/v1/jobs', bulkBody(7, 800));
    const j = await pollJob(res.body['requestId'], (x) => x['bundle']?.state === 'ready');
    assert.equal(j['bundle'].state, 'ready');
    assert.equal(j['bundle'].parts.length, 1);
    const part = j['bundle'].parts[0];
    assert.equal(part.documents, 7);
    const z = await download(part.downloadUrl);
    assert.equal(z.status, 200);
    assert.equal(z.headers['content-type'], 'application/zip');
    assert.equal(sha256(z.raw), part.sha256, 'served bytes match the recorded hash');
    assert.equal(z.raw.length, part.bytes);
    const entries = await readZip(Buffer.from(z.raw));
    assert.equal(entries.length, 7);
    for (const [i, e] of entries.entries()) {
      assert.equal(e.name, `${pad(i)}_bulk-800-${i}.pdf`);
      assert.deepEqual(e.data, Buffer.from((await download(j['jobs'][i].downloadUrl)).raw), `${e.name} equals the individual download`);
      assert.equal(e.crc32 >>> 0, crc32(e.data) >>> 0);
    }
  });

  it('the manifest says what exists, where it is, and its hash', async () => {
    await startWorker();
    const res = await post(app, '/v1/jobs', bulkBody(4, 810));
    const rid = res.body['requestId'];
    await pollJob(rid, (x) => x['bundle']?.state === 'ready');
    const m = (await get(`/v1/jobs/${rid}/manifest`)).json();
    assert.equal(m['total'], 4);
    assert.equal(m['documents'].length, 4);
    assert.equal(m['bundle'].state, 'ready');
    for (const [i, d] of m['documents'].entries()) {
      assert.equal(d.docIndex, i);
      assert.equal(d.status, 'done');
      assert.equal(d.part, 1);
      assert.equal(d.filename, `${pad(i)}_bulk-810-${i}.pdf`);
      assert.equal(sha256((await download(d.downloadUrl)).raw), d.sha256);
    }
    assert.equal((await get(`/v1/jobs/${rid}/manifest`, 'cust-2')).status, 404);
    assert.equal((await get(`/v1/jobs/${rid}/manifest`, null)).status, 400);
  });

  it('splits into parts under the size limit; each document is in exactly one; parts resume with Range', async () => {
    const w = await startWorker();
    const probe = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 820));
    const size = Number((await pool.query('SELECT byte_size FROM pdf.documents WHERE id = $1', [probe.body['documentId']])).rows[0].byte_size);
    await w.stop();
    started.pop();
    await startWorker({ cfg: { BUNDLE_PART_BYTES: Math.floor(size * 2.5) } });
    const res = await post(app, '/v1/jobs', bulkBody(7, 830));
    const j = await pollJob(res.body['requestId'], (x) => x['bundle']?.state === 'ready');
    const parts = j['bundle'].parts as Record<string, any>[];
    assert.ok(parts.length >= 3, `expected several parts, got ${parts.length}`);
    assert.deepEqual(parts.map((p) => p['part']), parts.map((_, i) => i + 1));
    assert.ok(parts.every((p) => p['total'] === parts.length));
    assert.ok(parts.every((p) => p['documents'] <= 2));
    const names: string[] = [];
    for (const p of parts) {
      const full = await download(p['downloadUrl']);
      for (const e of await readZip(Buffer.from(full.raw))) names.push(e.name);
      const mid = Math.floor(full.raw.length / 2);
      const a = await download(p['downloadUrl'], `bytes=0-${mid - 1}`);
      const b = await download(p['downloadUrl'], `bytes=${mid}-`);
      assert.equal(a.status, 206);
      assert.equal(sha256(Buffer.concat([a.raw, b.raw])), p['sha256'], 'a resumed download reassembles to the recorded hash');
    }
    assert.deepEqual(names, Array.from({ length: 7 }, (_, i) => `${pad(i)}_bulk-830-${i}.pdf`));
  });

  it('bundles the documents that succeeded when some failed, and the manifest names the failures', async () => {
    const renderer = new FakeRenderer({ beforeRender: (n) => { if (n === 3) throw new PermanentRenderError('invalid_document', 'row 7'); } });
    await startWorker({ renderer });
    const res = await post(app, '/v1/jobs', bulkBody(6, 840));
    const rid = res.body['requestId'];
    const j = await pollJob(rid, (x) => x['bundle']?.state === 'ready');
    assert.equal(j['status'], 'partial');
    const entries = await readZip(Buffer.from((await download(j['bundle'].parts[0].downloadUrl)).raw));
    assert.equal(entries.length, 5);
    const m = (await get(`/v1/jobs/${rid}/manifest`)).json();
    const failed = m['documents'].filter((d: any) => d.status === 'permanent_failed');
    assert.equal(failed.length, 1);
    assert.deepEqual([failed[0].filename, failed[0].part, failed[0].downloadUrl, failed[0].errorCode], [null, null, null, 'invalid_document']);
  });

  it('reports the bundle as unavailable when every document failed', async () => {
    await startWorker({ renderer: new FakeRenderer({ beforeRender: () => { throw new PermanentRenderError('invalid_document', 'no'); } }) });
    const res = await post(app, '/v1/jobs', bulkBody(3, 850));
    const j = await pollJob(res.body['requestId'], bundleSettled);
    assert.equal(j['status'], 'failed');
    assert.equal(j['bundle'].state, 'unavailable');
    assert.deepEqual(j['bundle'].parts, []);
  });

  it('refuses to bundle a stored PDF that no longer matches its recorded hash', async () => {
    await startWorker({ cfg: { ...quick, BUNDLE_RETRY_SECONDS: 0.1 } });
    const docs = bulkBody(3, 900).documents;
    for (const document of docs) {
      assert.equal((await post(app, '/v1/documents:render?wait=3000', { customerId: 'cust-1', provenance: prov, document })).status, 200);
    }
    const victim = (await pool.query('SELECT s3_key FROM pdf.documents ORDER BY created_at LIMIT 1')).rows[0].s3_key as string;
    await storage.put(victim, Buffer.from('%PDF-swapped'));
    // Same content again: every job is a cache hit, so the bundle is assembled straight away.
    const res = await post(app, '/v1/jobs', { customerId: 'cust-1', provenance: prov, documents: docs });
    const j = await pollJob(res.body['requestId'], bundleSettled, 20_000);
    assert.equal(j['bundle'].state, 'failed');
    assert.match(j['bundle'].error, /does not match its recorded SHA-256/);
    assert.deepEqual(j['bundle'].parts, [], 'nothing may be published');
    assert.equal((await pool.query('SELECT bundle_attempts n FROM pdf.requests ORDER BY created_at DESC LIMIT 1')).rows[0].n, 3);
  });

  it('a bundle whose assembler died is picked up again after its lease expires', async () => {
    const first = await startWorker({ cfg: quick });
    const docs = bulkBody(3, 910).documents;
    for (const document of docs) await post(app, '/v1/documents:render?wait=3000', { customerId: 'cust-1', provenance: prov, document });
    await first.stop();
    started.pop();
    const res = await post(app, '/v1/jobs', { customerId: 'cust-1', provenance: prov, documents: docs });
    const rid = res.body['requestId'];
    const dead = await claimBundle(pool, 0.3, 3); // an assembler that claims and vanishes
    assert.equal(dead?.id, rid);
    assert.equal((await get(`/v1/jobs/${rid}`)).json()['bundle'].state, 'building');
    await startWorker({ cfg: quick });
    const j = await pollJob(rid, (x) => x['bundle']?.state === 'ready');
    assert.equal(j['bundle'].state, 'ready');
    assert.equal((await pool.query('SELECT bundle_attempts n FROM pdf.requests WHERE id = $1', [rid])).rows[0].n, 2);
  });

  it('a single request has no bundle', async () => {
    await startWorker();
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 920));
    const rid = (await pool.query('SELECT id FROM pdf.requests')).rows[0].id as string;
    assert.equal(res.status, 200);
    assert.equal((await get(`/v1/jobs/${rid}`)).json()['bundle'], undefined);
  });
});

describe('purchase orders', () => {
  const poBody = (rows: number, seed: number, customerId = 'cust-1') => ({
    customerId,
    provenance: { capturedAt: '2026-10-12T14:32:07+05:30' },
    document: purchaseOrderToEnvelope(makePurchaseOrder(rows, seed)).document,
  });
  const prov = { capturedAt: '2026-10-12T14:32:07+05:30' };

  it('renders a purchase order and serves it like any other document', async () => {
    await startWorker();
    const res = await post(app, '/v1/documents:render?wait=3000', poBody(5, 1000));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const f = await download(res.body['downloadUrl']);
    assert.equal(Buffer.from(f.raw).subarray(0, 5).toString(), '%PDF-');
    const row = (await pool.query('SELECT template_version FROM pdf.documents')).rows[0];
    assert.equal(row.template_version, 'purchase-order@0.1.0');
    assert.equal((await pool.query('SELECT pdf.verify_ledger() v')).rows[0].v, null);
  });

  it('dedupes an identical purchase order, and never mixes it up with an invoice', async () => {
    const { renderer } = await startWorker();
    const a = await post(app, '/v1/documents:render?wait=3000', poBody(5, 1010));
    const b = await post(app, '/v1/documents:render?wait=3000', poBody(5, 1010));
    const inv = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 1010));
    assert.equal(a.body['documentId'], b.body['documentId']);
    assert.notEqual(a.body['documentId'], inv.body['documentId']);
    assert.equal(renderer.rendered, 2, 'one PO render + one invoice render');
  });

  it('rejects an invalid purchase order naming the field, and enforces the row cap and exclusivity', async () => {
    const bad = poBody(5, 1020);
    (bad.document.data as any).items[2].qty = 'many';
    const r1 = await post(app, '/v1/documents:render?wait=0', bad);
    assert.equal(r1.status, 422);
    assert.equal(r1.body['error'], 'invalid_document');
    assert.match(r1.body['message'], /items\.2\.qty/);

    const big = await post(app, '/v1/documents:render?wait=0', poBody(25, 1021));
    assert.equal(big.body['error'], 'document_too_large');

    await post(app, '/v1/documents:render?wait=0', poBody(9, 1022)); // EXCLUSIVE_ROWS=8
    assert.equal((await pool.query('SELECT exclusive FROM pdf.jobs WHERE complexity_score = 9')).rows[0].exclusive, true);
  });

  it('a bulk may mix invoices and purchase orders; the bundle holds all of them', async () => {
    await startWorker();
    const documents = [
      ...Array.from({ length: 3 }, (_, i) => mk(5, 1100 + i, `inv-${i}`).document),
      ...Array.from({ length: 3 }, (_, i) => purchaseOrderToEnvelope(makePurchaseOrder(5, 1100 + i), `po-${i}`).document),
    ];
    const res = await post(app, '/v1/jobs', { customerId: 'cust-1', provenance: prov, documents });
    const rid = res.body['requestId'];
    const j = await pollJob(rid, (x) => x['bundle']?.state === 'ready');
    assert.equal(j['status'], 'done');
    const entries = await readZip(Buffer.from((await download(j['bundle'].parts[0].downloadUrl)).raw));
    assert.deepEqual(entries.map((e) => e.name), ['001_inv-0.pdf', '002_inv-1.pdf', '003_inv-2.pdf', '004_po-0.pdf', '005_po-1.pdf', '006_po-2.pdf']);
    const types = (await pool.query('SELECT template_version, count(*)::int n FROM pdf.documents GROUP BY 1 ORDER BY 1')).rows;
    assert.deepEqual(types.map((t) => [t.template_version, t.n]), [['invoice-gst@0.1.0', 3], ['purchase-order@0.1.0', 3]]);
  });
});

describe('verification', () => {
  const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

  /** Renders one document and returns what a recipient would hold: its bytes and QR content hash. */
  async function issue(seed: number) {
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, seed));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const bytes = Buffer.from((await download(res.body['downloadUrl'])).raw);
    const row = (await pool.query('SELECT content_hash, sha256 FROM pdf.documents WHERE id = $1', [res.body['documentId']])).rows[0];
    return { bytes, contentHash: row.content_hash as string, sha: row.sha256 as string, documentId: res.body['documentId'] as string };
  }
  // No Authorization header anywhere below: a person scanning a printed QR has no token.
  const verifyGet = (hash: string, accept?: string) =>
    app.inject({ method: 'GET', url: `/v1/verify/${hash}`, headers: accept ? { accept } : {} });
  const verifyPost = (bytes: Uint8Array, query = '', type = 'application/pdf') =>
    app.inject({ method: 'POST', url: `/v1/verify${query}`, headers: { 'content-type': type }, payload: Buffer.from(bytes) });

  it('answers a QR scan without a token, with ledger facts and no customer data', async () => {
    await startWorker();
    const d = await issue(1200);
    const r = await verifyGet(d.contentHash);
    assert.equal(r.statusCode, 200);
    const j = r.json();
    assert.equal(j.verdict, 'issued');
    assert.equal(j.sha256, d.sha);
    assert.equal(j.templateVersion, 'invoice-gst@0.1.0');
    assert.equal(j.ledgerSeq, 1);
    assert.deepEqual(Object.keys(j).sort(), ['issuedAt', 'ledgerSeq', 'rendererVersion', 'sha256', 'sizeBytes', 'templateVersion', 'verdict']);
    assert.equal(j.sizeBytes, d.bytes.length);
  });

  it('serves a readable, script-free page to a phone browser', async () => {
    await startWorker();
    const d = await issue(1210);
    const r = await verifyGet(d.contentHash, 'text/html,application/xhtml+xml');
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
    assert.match(r.body, /Issued by this service/);
    assert.ok(!/<script/i.test(r.body));
    const nf = await verifyGet('ab'.repeat(32), 'text/html');
    assert.equal(nf.statusCode, 404);
    assert.match(nf.body, /Not recognised/);
  });

  it('does not confirm anything it did not issue, and does not distinguish malformed codes', async () => {
    for (const h of ['cd'.repeat(32), 'not-a-hash', 'AB'.repeat(32), '1'.repeat(63)]) {
      const r = await verifyGet(h);
      assert.equal(r.statusCode, 404, h);
      assert.deepEqual(r.json(), { verdict: 'unknown' });
    }
  });

  it('upload: the original bytes are authentic, with or without the QR hash', async () => {
    await startWorker();
    const d = await issue(1220);
    const a = (await verifyPost(d.bytes)).json();
    assert.equal(a.verdict, 'authentic');
    assert.equal(a.sha256, d.sha);
    const b = (await verifyPost(d.bytes, `?expected=${d.contentHash}`)).json();
    assert.equal(b.verdict, 'authentic');
    assert.equal(b.ledgerSeq, 1);
  });

  it('upload: ONE changed byte is detected, and the QR hash turns "unknown" into "modified"', async () => {
    await startWorker();
    const d = await issue(1230);
    const tampered = Buffer.from(d.bytes);
    const mid = tampered.length >> 1;
    tampered.writeUInt8(tampered.readUInt8(mid) ^ 0x01, mid);
    const without = (await verifyPost(tampered)).json();
    assert.equal(without.verdict, 'not_recognised');
    const withQr = (await verifyPost(tampered, `?expected=${d.contentHash}`)).json();
    assert.equal(withQr.verdict, 'modified');
    assert.equal(withQr.issuedSha256, d.sha);
    assert.notEqual(withQr.sha256, d.sha);
    // Appending bytes after %%EOF (a classic way to hide a change) is caught the same way.
    const appended = Buffer.concat([d.bytes, Buffer.from('\n%hidden change\n')]);
    assert.equal((await verifyPost(appended, `?expected=${d.contentHash}`)).json().verdict, 'modified');
  });

  it('upload: a QR code we never issued, bad input, and the wrong content type', async () => {
    await startWorker();
    const d = await issue(1240);
    assert.equal((await verifyPost(d.bytes, `?expected=${'ef'.repeat(32)}`)).json().verdict, 'unknown_document');
    assert.equal((await verifyPost(d.bytes, '?expected=nope')).statusCode, 400);
    assert.equal((await verifyPost(Buffer.alloc(0))).statusCode, 400);
    assert.equal((await verifyPost(d.bytes, '', 'image/png')).statusCode, 415);
    assert.equal((await verifyPost(d.bytes, '', 'text/plain')).statusCode, 400, 'a parsed non-binary body gets the helpful 400');
  });

  it('upload: refuses a body over 32 MB', async () => {
    const r = await verifyPost(Buffer.alloc(33 * 1024 * 1024, 1));
    assert.equal(r.statusCode, 413);
  });

  it('a tampered ledger row is reported as a record integrity failure, never as authentic', async () => {
    await startWorker();
    const d = await issue(1250);
    await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
    await pool.query(`UPDATE pdf.document_ledger SET sha256 = $1 WHERE document_id = $2`, ['f'.repeat(64), d.documentId]);
    await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
    assert.equal((await verifyGet(d.contentHash)).json().verdict, 'record_integrity_failure');
    assert.equal((await verifyPost(d.bytes, `?expected=${d.contentHash}`)).json().verdict, 'record_integrity_failure');
  });

  it('the full-chain audit needs a token, passes on an intact ledger, and names the first broken row', async () => {
    await startWorker();
    const docs = [await issue(1260), await issue(1261), await issue(1262)];
    assert.equal((await app.inject({ method: 'GET', url: '/v1/ledger/verify' })).statusCode, 401);
    const ok = (await get('/v1/ledger/verify', null)).json();
    assert.deepEqual(ok, { intact: true, firstBrokenSeq: null, entries: 3 });

    await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
    await pool.query(`UPDATE pdf.document_ledger SET byte_size = byte_size + 1 WHERE document_id = $1`, [docs[1]!.documentId]);
    await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
    const bad = (await get('/v1/ledger/verify', null)).json();
    assert.deepEqual(bad, { intact: false, firstBrokenSeq: 2, entries: 3 });
  });
});

describe('synchronous wait', () => {
  // Regression for a defect the burst load test found: the API held every request for the full
  // wait window even when hundreds of jobs were queued, so nothing could finish inside it.
  it('answers 202 at once when the queue is too deep for a render to finish in the window', async () => {
    const a = buildApp({ pool, storage, cfg: { ...cfg, DEPTH_SYNC_MAX: 3 }, localStorage: storage });
    for (let i = 0; i < 2; i++) await post(a, '/v1/documents:render?wait=0', singleBody(5, 1300 + i)); // depth 2
    const t0 = Date.now();
    const res = await post(a, '/v1/documents:render?wait=3000', singleBody(5, 1310)); // depth 3 >= 3
    assert.equal(res.status, 202);
    assert.ok(Date.now() - t0 < 1000, `held the connection for ${Date.now() - t0} ms despite a deep queue`);
    await a.close();
  });

  it('still waits (up to the cap) while the queue is shallow', async () => {
    const a = buildApp({ pool, storage, cfg: { ...cfg, DEPTH_SYNC_MAX: 50, WAIT_MAX_MS: 700 }, localStorage: storage });
    const t0 = Date.now();
    const res = await post(a, '/v1/documents:render?wait=3000', singleBody(5, 1320)); // no worker: cannot finish
    assert.equal(res.status, 202);
    const held = Date.now() - t0;
    assert.ok(held >= 600 && held < 2000, `expected to wait about the 700 ms cap, waited ${held} ms`);
    await a.close();
  });
});

describe('browser access to signed downloads (CORS) and verification hashes', () => {
  it('answers the Range preflight and exposes the headers a progress/resume UI needs', async () => {
    await startWorker();
    const res = await post(app, '/v1/documents:render?wait=3000', singleBody(5, 1400));
    const url = pathOf(res.body['downloadUrl']);

    const pre = await app.inject({
      method: 'OPTIONS', url,
      headers: { origin: 'http://erp.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'range' },
    });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers['access-control-allow-origin'], '*');
    assert.match(String(pre.headers['access-control-allow-headers']), /range/i);

    const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=0-9', origin: 'http://erp.example' } });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers['access-control-allow-origin'], '*');
    for (const h of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
      assert.match(String(part.headers['access-control-expose-headers']), new RegExp(h, 'i'), `${h} must be exposed`);
    }
    // An invalid signature is still refused (CORS is not a bypass).
    assert.equal((await app.inject({ method: 'GET', url: url.replace(/sig=[0-9a-f]{4}/, 'sig=0000') })).statusCode, 403);
  });

  it('job views and the manifest expose each document\'s content hash (the QR/verify key)', async () => {
    await startWorker();
    const res = await post(app, '/v1/jobs', bulkBody(3, 1410));
    const rid = res.body['requestId'];
    const j = await pollJob(rid, (x) => x['bundle']?.state === 'ready');
    const hashes = (await pool.query(`SELECT content_hash FROM pdf.jobs WHERE request_id = $1 ORDER BY doc_index`, [rid])).rows.map((r) => r.content_hash);
    assert.deepEqual(j['jobs'].map((x: any) => x['contentHash']), hashes);
    assert.ok(hashes.every((h: string) => /^[0-9a-f]{64}$/.test(h)));
    const m = (await get(`/v1/jobs/${rid}/manifest`)).json();
    assert.deepEqual(m['documents'].map((d: any) => d['contentHash']), hashes);
  });
});
