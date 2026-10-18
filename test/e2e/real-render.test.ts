// Full stack with REAL Chromium. Needs the Docker image (Chrome + fonts) and a Postgres:
//   docker run --rm --cpus=2 --memory=3g -e PDF_TEST_DATABASE_URL=postgres://postgres:test@host.docker.internal:54329/postgres \
//     tranzact-bench npx tsx --test test/e2e/real-render.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import type pg from 'pg';
import puppeteer from 'puppeteer';
import { buildApp } from '../../src/api/app.js';
import { type Config, loadConfig } from '../../src/config.js';
import { silentLogger } from '../../src/log.js';
import { pinPdfDates } from '../../src/render/pdfdates.js';
import { contentHash } from '../../src/shared/hash.js';
import { BrowserPool, PuppeteerRenderer, installNetworkBlock } from '../../src/render/puppeteer-renderer.js';
import { TransientRenderError } from '../../src/render/renderer.js';
import { invoiceToEnvelope, purchaseOrderToEnvelope } from '../../src/shared/envelope.js';
import { makeInvoice, makePurchaseOrder } from '../../src/shared/fixtures.js';
import { LocalStorage } from '../../src/storage/storage.js';
import { JobNotifier } from '../../src/worker/notifier.js';
import { Worker } from '../../src/worker/worker.js';
import { createTestDb } from '../integration/helpers.js';
import { PNG } from 'pngjs';
import { verifyUrl } from '../../src/verify/qr.js';
import { decodeQr } from '../qr-decode.js';
import { readZip } from '../zip-reader.js';

const TOKEN = 'test-token-test-token';
const CAPTURED = '2026-10-12T14:32:07+05:30'; // = 2026-10-12T09:02:07Z
const VERIFY_BASE = 'https://verify.tranzact.example';
let pool: pg.Pool;
let cfg: Config;
let storage: LocalStorage;
let app: FastifyInstance;
let renderer: PuppeteerRenderer;
let worker: Worker;
let notifier: JobNotifier;
let n = 0;

const body = (rows: number, seed: number, mutate?: (d: Record<string, any>) => void) => {
  const { document, provenance } = invoiceToEnvelope(makeInvoice(rows, seed), `doc-${seed}`);
  mutate?.(document.data as Record<string, any>);
  return { customerId: 'cust-1', provenance: { ...provenance, capturedAt: CAPTURED }, document };
};
async function render(rows: number, seed: number, wait = 30_000, mutate?: (d: Record<string, any>) => void, payload?: unknown) {
  const t0 = performance.now();
  const res = await app.inject({
    method: 'POST', url: `/v1/documents:render?wait=${wait}`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'idempotency-key': `e2e-key-${++n}-${seed}` },
    payload: JSON.stringify(payload ?? body(rows, seed, mutate)),
  });
  let json = res.json() as Record<string, any>;
  let status = res.statusCode;
  // The API caps the synchronous wait at WAIT_MAX_MS whatever the caller asks for, so a slow
  // render legitimately answers 202. A real client then polls, exactly as done here.
  if (status === 202) {
    const give = performance.now() + wait;
    for (;;) {
      const j = (await app.inject({ method: 'GET', url: `/v1/jobs/${json['requestId']}`, headers: { authorization: `Bearer ${TOKEN}`, 'x-customer-id': 'cust-1' } })).json();
      if (j.status === 'done') {
        status = 200;
        json = { status: 'ready', documentId: j.jobs[0].documentId, downloadUrl: j.jobs[0].downloadUrl };
        break;
      }
      if (j.status === 'failed' || performance.now() > give) {
        status = j.status === 'failed' ? 422 : 504;
        json = { error: j.jobs?.[0]?.errorCode ?? 'timeout' };
        break;
      }
      await sleep(25);
    }
  }
  return { status, json, ms: performance.now() - t0 };
}
const pathOf = (u: string): string => new URL(u).pathname + new URL(u).search;
const pct = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;

before(async () => {
  const db = await createTestDb('e2e');
  pool = db.pool;
  storage = new LocalStorage(mkdtempSync(join(tmpdir(), 'pdf-e2e-')), 'http://test', 'url-signing-secret-1234');
  cfg = loadConfig({
    DATABASE_URL: db.url, URL_SIGNING_SECRET: 'url-signing-secret-1234', SERVICE_TOKEN: TOKEN,
    WORKER_CONCURRENCY: '2', POLL_INTERVAL_MS: '1000', EXCLUSIVE_ROWS: '1000', MAX_ROWS: '3000',
  });
  renderer = new PuppeteerRenderer({ concurrency: 2, timeoutMs: 120_000, verifyBaseUrl: VERIFY_BASE });
  notifier = new JobNotifier(db.url, silentLogger);
  await notifier.start();
  worker = new Worker({ pool, storage, renderer, cfg, log: silentLogger, notifier });
  worker.start();
  app = buildApp({ pool, storage, cfg, localStorage: storage });
});
after(async () => {
  await worker.stop();
  await notifier.stop();
  await renderer.close();
  await app.close();
  await pool.end();
});

describe('real Chromium through the whole stack', () => {
  it('renders a multi-page invoice; the served bytes match the ledgered hash', async () => {
    const r = await render(25, 1);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const f = await app.inject({ method: 'GET', url: pathOf(r.json['downloadUrl']) });
    const bytes = f.rawPayload;
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    assert.ok(pages >= 2 && pages <= 3, `25 rows should be 2 pages (Phase 1), got ${pages}`);
    const row = (await pool.query('SELECT sha256 FROM pdf.documents WHERE id=$1', [r.json['documentId']])).rows[0];
    assert.equal(createHash('sha256').update(bytes).digest('hex'), row.sha256);
    assert.equal((await pool.query('SELECT pdf.verify_ledger() v')).rows[0].v, null);
    console.log(`METRIC first-render (cold browser) ${r.ms.toFixed(0)} ms, ${bytes.length} bytes, ${pages} pages`);
  });

  it('renders a purchase order as a real multi-page PDF, including a hostile vendor name', async () => {
    const { document } = purchaseOrderToEnvelope(makePurchaseOrder(40, 9), 'po-e2e');
    (document.data as any).vendor.name = '<script>alert(1)</script>Acme & Sons {{7*7}}';
    const r = await render(40, 9, 30_000, undefined, { customerId: 'cust-1', provenance: { capturedAt: CAPTURED }, document });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const bytes = (await app.inject({ method: 'GET', url: pathOf(r.json['downloadUrl']) })).rawPayload;
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    assert.ok(pages >= 3 && pages <= 5, `40 PO rows should span a few pages, got ${pages}`);
    const row = (await pool.query(`SELECT template_version FROM pdf.documents WHERE id = $1`, [r.json['documentId']])).rows[0];
    assert.equal(row.template_version, 'purchase-order@0.1.0');
    console.log(`METRIC purchase order 40 rows: ${r.ms.toFixed(0)} ms, ${pages} pages, ${bytes.length} bytes`);
  });

  it('prints a QR that a scanner reads back to this document\'s verify URL, and that URL verifies it', async () => {
    const r = await render(25, 11);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const row = (await pool.query('SELECT content_hash, sha256 FROM pdf.documents WHERE id = $1', [r.json['documentId']])).rows[0];

    // The exact HTML the renderer prints, rasterised in print mode and read with an independent decoder.
    const html = renderer.buildHtml({
      documentType: 'tax_invoice', templateVersion: 'invoice-gst@0.1.0', strategy: 'single_pass',
      contentHash: row.content_hash, capturedAt: new Date(CAPTURED), data: body(25, 11).document.data,
    });
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    let shot: Uint8Array;
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 2 });
      await page.emulateMediaType('print');
      await page.setContent(html, { waitUntil: 'load' });
      shot = await page.screenshot({ fullPage: true, type: 'png' });
    } finally {
      await browser.close();
    }
    const png = PNG.sync.read(Buffer.from(shot));
    const decoded = decodeQr(new Uint8ClampedArray(png.data), png.width, png.height);
    assert.equal(decoded, verifyUrl(VERIFY_BASE, row.content_hash), 'the QR in the footer must decode to the verify URL');

    // Following the printed URL (path only: the test host differs) identifies the document...
    const hit = await app.inject({ method: 'GET', url: new URL(decoded!).pathname });
    assert.equal(hit.json().verdict, 'issued');
    assert.equal(hit.json().sha256, row.sha256);
    // ...and the PDF the customer actually received is authentic, while one changed byte is not.
    const pdf = Buffer.from((await app.inject({ method: 'GET', url: pathOf(r.json['downloadUrl']) })).rawPayload);
    const post = (b: Buffer) => app.inject({ method: 'POST', url: `/v1/verify?expected=${row.content_hash}`, headers: { 'content-type': 'application/pdf' }, payload: b });
    assert.equal((await post(pdf)).json().verdict, 'authentic');
    const bad = Buffer.from(pdf);
    bad.writeUInt8(bad.readUInt8(bad.length >> 1) ^ 1, bad.length >> 1);
    assert.equal((await post(bad)).json().verdict, 'modified');
  });

  it('stamps the capture time, not the render time, into the PDF dates', async () => {
    const r = await render(5, 2);
    const bytes = (await app.inject({ method: 'GET', url: pathOf(r.json['downloadUrl']) })).rawPayload;
    const head = bytes.subarray(0, 4096).toString('latin1');
    assert.match(head, /\/CreationDate \(D:20261012090207\+00'00'\)/);
    assert.match(head, /\/ModDate \(D:20261012090207\+00'00'\)/);
  });

  it('is byte-reproducible once dates are pinned (raw output differs by render time)', async () => {
    const data = body(25, 3).document.data;
    const req = { documentType: 'tax_invoice', templateVersion: 'invoice-gst@0.1.0', strategy: 'single_pass' as const,
      contentHash: contentHash({ templateVersion: 'invoice-gst@0.1.0', data }), capturedAt: new Date(CAPTURED), data };
    const a = await renderer.render(req);
    await sleep(1100); // cross a clock-second boundary
    const b = await renderer.render(req);
    const sha = (u: Uint8Array): string => createHash('sha256').update(u).digest('hex');
    assert.notEqual(sha(a.pdf), sha(b.pdf), 'raw Chromium output should differ by its timestamp');
    const pa = pinPdfDates(a.pdf, req.capturedAt);
    const pb = pinPdfDates(b.pdf, req.capturedAt);
    assert.equal(pa.pinned && pb.pinned, true);
    assert.equal(sha(pa.pdf), sha(pb.pdf), 'pinned output must be identical');
  });

  it('gives the renderer no network: a live local server sees zero requests', async () => {
    let hits = 0;
    const srv = createServer((_q, res) => { hits++; res.end('x'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    try {
      const page = await browser.newPage();
      const blocked: string[] = [];
      await installNetworkBlock(page, (u) => blocked.push(u));
      // JS stays ENABLED here on purpose: even if script ran, it still could not reach the network.
      await page.setContent(
        `<img src="http://127.0.0.1:${port}/img.png"><link rel="stylesheet" href="http://127.0.0.1:${port}/a.css">` +
          `<script>fetch('http://127.0.0.1:${port}/fetch');new Image().src='http://127.0.0.1:${port}/beacon'</script>` +
          `<iframe src="http://127.0.0.1:${port}/frame"></iframe>`,
        { waitUntil: 'load' },
      );
      await sleep(500);
      assert.equal(hits, 0, `server saw ${hits} request(s); blocked: ${blocked.join(', ')}`);
      assert.ok(blocked.length >= 3, `expected the attempts to be blocked, saw ${blocked.length}`);
    } finally {
      await browser.close();
      srv.close();
    }
  });

  it('hostile text in customer fields is rendered inert', async () => {
    let hits = 0;
    const srv = createServer((_q, res) => { hits++; res.end('x'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const evil = `<img src="http://127.0.0.1:${port}/leak"><script>fetch("http://127.0.0.1:${port}/s")</script>{{7*7}}`;
      const r = await render(5, 4, 30_000, (d) => {
        d['items'][0].description = evil;
        d['buyer'].name = evil;
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      await sleep(300);
      assert.equal(hits, 0, 'injected markup must not cause any request');
    } finally {
      srv.close();
    }
  });

  it('renders a 1000-row document (exclusive) end to end', async () => {
    const r = await render(1000, 5, 90_000);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await pool.query(`SELECT exclusive FROM pdf.jobs WHERE complexity_score = 1000`)).rows[0].exclusive, true);
    const bytes = (await app.inject({ method: 'GET', url: pathOf(r.json['downloadUrl']) })).rawPayload;
    assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 55);
    console.log(`METRIC 1000-row single ${r.ms.toFixed(0)} ms, ${(bytes.length / 1048576).toFixed(1)} MB`);
  });

  it('a render that hits the timeout kills the browser and the next one still works', async () => {
    renderer.timeoutMs = 300;
    const t0 = performance.now();
    await assert.rejects(
      renderer.render({ documentType: 'tax_invoice', templateVersion: 'invoice-gst@0.1.0', strategy: 'single_pass',
        contentHash: 'cd'.repeat(32), capturedAt: new Date(CAPTURED), data: body(1500, 6).document.data }),
      (e: unknown) => e instanceof TransientRenderError && e.code === 'render_timeout',
    );
    assert.ok(performance.now() - t0 < 5000, 'must not wait for the full render');
    renderer.timeoutMs = 120_000;
    const r = await render(5, 7);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });

  it('survives a crashed browser (pool relaunches)', async () => {
    const p = new BrowserPool(1, 100);
    try {
      await p.run(async (b) => b.version());
      await assert.rejects(p.run(async (b, kill) => { kill(); await sleep(200); await b.newPage(); }));
      const v = await p.run(async (b) => { const pg2 = await b.newPage(); await pg2.close(); return b.version(); });
      assert.match(v, /Chrome/);
    } finally {
      await p.close();
    }
  });

  it('handles simultaneous requests on two slots', async () => {
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => render(25, 100 + i)));
    assert.deepEqual(rs.map((r) => r.status), Array(6).fill(200));
    console.log(`METRIC 6 simultaneous singles: slowest ${Math.max(...rs.map((r) => r.ms)).toFixed(0)} ms`);
  });

  it('end-to-end single-document latency vs the 5 s target (sequential, warm)', async () => {
    await render(25, 200); // warm
    const ms: number[] = [];
    for (let i = 0; i < 30; i++) {
      const r = await render(i % 3 === 0 ? 100 : 25, 300 + i);
      assert.equal(r.status, 200);
      ms.push(r.ms);
    }
    const p50 = pct(ms, 50), p95 = pct(ms, 95);
    console.log(`METRIC single e2e (30 req, 25/100 rows, API+DB+storage+Chromium): p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${Math.max(...ms).toFixed(0)} ms`);
    assert.ok(p95 < 5000, `p95 ${p95} ms exceeds the 5 s target`);
  });

  it('a bulk of 20 real documents completes with visible progress', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => invoiceToEnvelope(makeInvoice(25, 400 + i), `b-${i}`).document);
    const t0 = performance.now();
    const res = await app.inject({
      method: 'POST', url: '/v1/jobs',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'idempotency-key': `bulk-${++n}-real` },
      payload: JSON.stringify({ customerId: 'cust-1', provenance: { capturedAt: CAPTURED }, documents: docs }),
    });
    assert.equal(res.statusCode, 202);
    const id = res.json()['requestId'];
    let partial = false;
    for (;;) {
      const j = (await app.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: { authorization: `Bearer ${TOKEN}`, 'x-customer-id': 'cust-1' } })).json();
      if (j.counts.done > 0 && j.counts.done < 20) partial = true;
      if (j.status === 'done') break;
      assert.ok(performance.now() - t0 < 120_000, 'bulk timed out');
      await sleep(100);
    }
    const s = (performance.now() - t0) / 1000;
    assert.ok(partial);
    console.log(`METRIC bulk 20 x 25-row: ${s.toFixed(1)} s (${((20 / s) * 60).toFixed(0)} docs/min)`);

    // The bundle: real PDFs zipped, every one still a valid multi-page document.
    let bundle: Record<string, any> | undefined;
    for (let i = 0; i < 100 && bundle?.['state'] !== 'ready'; i++) {
      const j = (await app.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: { authorization: `Bearer ${TOKEN}`, 'x-customer-id': 'cust-1' } })).json();
      bundle = j.bundle;
      if (bundle?.['state'] !== 'ready') await sleep(100);
    }
    assert.equal(bundle?.['state'], 'ready');
    const tBundle = (performance.now() - t0) / 1000;
    let total = 0;
    for (const p of bundle!['parts'] as Record<string, any>[]) {
      const z = await app.inject({ method: 'GET', url: pathOf(p['downloadUrl']) });
      assert.equal(createHash('sha256').update(z.rawPayload).digest('hex'), p['sha256']);
      for (const e of await readZip(Buffer.from(z.rawPayload))) {
        assert.equal(e.data.subarray(0, 5).toString(), '%PDF-');
        assert.ok((await PDFDocument.load(e.data)).getPageCount() >= 2, `${e.name} should be a real multi-page PDF`);
        total++;
      }
    }
    assert.equal(total, 20);
    console.log(`METRIC bundle ready ${(tBundle - s).toFixed(2)} s after the last document; ${(bundle!['parts'] as unknown[]).length} part(s), ${total} PDFs verified`);
  });
});
