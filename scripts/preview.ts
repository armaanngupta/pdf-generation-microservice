// Renders a document with real Chromium and saves PNG screenshots (print media) so the
// layout can be inspected by eye:
//   docker run --rm -v "<outdir>:/out" tranzact-bench npx tsx scripts/preview.ts /out purchase_order 12
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { formatIst } from '../src/render/renderer.js';
import { purchaseOrderToEnvelope, invoiceToEnvelope } from '../src/shared/envelope.js';
import { makeInvoice, makePurchaseOrder } from '../src/shared/fixtures.js';
import { checkData, lookupTemplate } from '../src/templates/registry.js';
import { contentHash } from '../src/shared/hash.js';
import { qrSvgDataUri, verifyUrl } from '../src/verify/qr.js';

const [outDir = '.', kind = 'purchase_order', rowsArg = '12'] = process.argv.slice(2);
const rows = Number(rowsArg);
const { document } =
  kind === 'purchase_order'
    ? purchaseOrderToEnvelope(makePurchaseOrder(rows, 3))
    : invoiceToEnvelope(makeInvoice(rows, 3));

const t = lookupTemplate(document.documentType, document.templateVersion);
if (!t.ok) throw new Error(t.message);
const c = checkData(t.def, document.data);
if (!c.ok) throw new Error(c.message);
const url = verifyUrl('https://verify.tranzact.example', contentHash(document));
const html = t.def.html(c.data, {
  templateVersion: document.templateVersion,
  capturedAt: formatIst(new Date('2026-10-12T09:02:07Z')),
  verifyUrl: url,
  qrDataUri: qrSvgDataUri(url),
});

mkdirSync(outDir, { recursive: true });
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1.5 });
  await page.emulateMediaType('print');
  await page.setContent(html, { waitUntil: 'load' });
  const file = `${outDir}/${kind}-${rows}.png`;
  await page.screenshot({ path: file as `${string}.png`, fullPage: true });
  console.log('wrote', file);
} finally {
  await browser.close();
}
