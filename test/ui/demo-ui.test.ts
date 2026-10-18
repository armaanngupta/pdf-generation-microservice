// Browser click-through of the demo ERP against the RUNNING compose stack (docker compose up -d):
//   npm run test:ui            (CHROME_PATH=... to use an installed Chrome instead of Puppeteer's)
// It drives the same screens a reviewer would and asserts on what the NFR visuals show.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer';

const BASE = process.env['ERP_URL'] ?? 'http://localhost:3300';
let browser: Browser;
let page: Page;

const text = (sel: string) => page.$eval(sel, (e) => e.textContent ?? '');
const clickRow = (num: string, attr: 'data-gen' | 'data-edit') =>
  page.evaluate(
    (n, a) => {
      const row = Array.from(document.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(n));
      (row?.querySelector(`[${a}]`) as HTMLElement | null)?.click();
    },
    num,
    attr,
  );
const newestTask = '#activity > div:first-child';

async function reachable(): Promise<boolean> {
  try {
    return (await fetch(`${BASE}/erp/api/config`)).ok;
  } catch {
    return false;
  }
}

describe('demo ERP UI', { skip: false }, () => {
  before(async () => {
    assert.ok(await reachable(), `the demo ERP is not reachable at ${BASE}; run: docker compose up -d`);
    const executablePath = process.env['CHROME_PATH'];
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'], ...(executablePath ? { executablePath } : {}) });
    page = await browser.newPage();
    await page.setViewport({ width: 1500, height: 900 });
    await page.goto(BASE, { waitUntil: 'networkidle0' });
  });
  after(async () => {
    await browser?.close();
  });

  it('shows TranZact branding and mock records', async () => {
    assert.match(await text('.brand'), /tranzact/i);
    const rows = await page.$$eval('tbody tr', (r) => r.length);
    assert.ok(rows > 10, `expected a populated table, got ${rows} rows`);
  });

  it('single download: step timeline, first-byte timer, 5 s badge, then verify and tamper', async () => {
    await page.click('[data-gen]');
    await page.waitForSelector('[data-act="open"]', { timeout: 60_000 });
    const card = await text(newestTask);
    assert.match(card, /Click → first byte of the PDF/);
    assert.match(card, /target 5 s/);
    assert.match(card, /repeatable read/);
    assert.match(await page.$eval(`${newestTask} .task-timer .l`, (e) => e.textContent ?? ''), /total/);

    await page.click('[data-act="verify"]');
    await page.waitForFunction((s) => (document.querySelector(s)?.textContent ?? '').includes('Authentic'), { timeout: 15_000 }, newestTask);
    await page.click('[data-act="tamper"]');
    await page.waitForFunction((s) => (document.querySelector(s)?.textContent ?? '').includes('Modified'), { timeout: 15_000 }, newestTask);
  });

  it('dropped connection resumes with an HTTP Range request', async () => {
    await page.click('#net [data-net="flaky"]');
    // the 600-row invoice is large enough to be dropped part-way
    await clickRow('000900', 'data-gen');
    await page.waitForFunction((s) => (document.querySelector(s)?.textContent ?? '').includes('Resumed with'), { timeout: 60_000 }, newestTask);
    const card = await text(newestTask);
    assert.match(card, /Range: bytes=\d+-/);
    assert.match(card, /HTTP 206/);
    await page.click('#net [data-net="normal"]');
    await page.waitForSelector(`${newestTask} [data-act="open"]`, { timeout: 60_000 });
  });

  it('an edit after generation marks the earlier PDF stale', async () => {
    await clickRow('000212', 'data-gen');
    await page.waitForSelector(`${newestTask} [data-act="open"]`, { timeout: 60_000 });
    await clickRow('000212', 'data-edit');
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('tbody tr')).some((r) => r.textContent?.includes('000212') && r.textContent.includes('stale PDF')),
      { timeout: 15_000 },
    );
  });

  it('bulk: progress to 100%, ZIP bundle part, manifest', async () => {
    // the table re-renders on every selection, so re-query the checkbox each time
    for (let i = 0; i < 6; i++) {
      await page.evaluate((k) => document.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox][data-k]')[k]?.click(), i);
    }
    await page.evaluate(() => (document.querySelector('#bulk-go') as HTMLElement).click());
    await page.waitForSelector(`${newestTask} [data-act="dl-part"]`, { timeout: 120_000 });
    const card = await text(newestTask);
    assert.match(card, /6 \/ 6/);
    assert.match(card, /ZIP bundle ready/);
    await page.click(`${newestTask} [data-act="dl-part"]`);
    await page.waitForSelector(`${newestTask} [data-act="save-part"]`, { timeout: 60_000 });
    await page.click(`${newestTask} [data-act="manifest"]`);
    await page.waitForFunction((sel) => (document.querySelector(sel)?.textContent ?? '').includes('what exists, what failed'), { timeout: 5_000 }, newestTask);
  });

  it('an over-limit document is rejected with a clear message', async () => {
    const big = await page.evaluate(async () => {
      const r = await (await fetch('/erp/api/records?type=invoice')).json();
      return (r.rows as { number: string; tooLarge: boolean }[]).find((x) => x.tooLarge)?.number ?? null;
    });
    assert.ok(big, 'the seed data should include an over-limit invoice');
    await clickRow(big, 'data-gen');
    await page.waitForFunction((s) => (document.querySelector(s)?.textContent ?? '').includes('the limit is 3000'), { timeout: 30_000 }, newestTask);
  });

  it('stress panel runs a burst and draws the queue', async () => {
    await page.evaluate(() => (document.querySelector('[data-view="stress"]') as HTMLElement).click());
    await page.waitForSelector('#st-go');
    await page.click('[data-preset="1"]'); // normal day: light load, finishes quickly
    await page.$eval('#s-seconds', (e) => {
      (e as HTMLInputElement).value = '5';
      e.dispatchEvent(new Event('input'));
    });
    await page.click('#st-go');
    await page.waitForFunction(() => /running|draining|finished/.test(document.querySelector('#st-stats')?.textContent ?? ''), { timeout: 15_000 });
    const painted = await page.$eval('#st-chart', (c) => (c as HTMLCanvasElement).width > 0);
    assert.ok(painted);
    await page.click('#st-stop');
  });

  it('verify page flags a file that was never issued', async () => {
    await page.evaluate(() => (document.querySelector('[data-view="verify"]') as HTMLElement).click());
    await page.waitForSelector('#vf');
    const input = await page.$('#vf');
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const f = path.join(os.tmpdir(), `not-issued-${Date.now()}.pdf`);
    await fs.writeFile(f, '%PDF-1.4\n% never issued by the service\n');
    await (input as unknown as { uploadFile(p: string): Promise<void> }).uploadFile(f);
    await page.waitForFunction(() => (document.querySelector('#vres')?.textContent ?? '').includes('Not recognised'), { timeout: 15_000 });
    await fs.rm(f);
  });

  it('service health shows an intact ledger', async () => {
    await page.evaluate(() => (document.querySelector('[data-view="ops"]') as HTMLElement).click());
    await page.waitForFunction(() => (document.querySelector('#ops-stats')?.textContent ?? '').includes('intact'), { timeout: 15_000 });
  });
});
