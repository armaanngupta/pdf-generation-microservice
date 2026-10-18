import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { invoiceToEnvelope, purchaseOrderToEnvelope } from '../shared/envelope.js';
import { makeInvoice, makePurchaseOrder } from '../shared/fixtures.js';
import { checkData, lookupTemplate } from './registry.js';

const ctx = { templateVersion: 'x@1.0.0', capturedAt: '12-Oct-2026 14:32:07 IST' };

// Markup that would do harm if it ever reached the page unescaped.
// 60 chars: fits the schema's 64-char cap on document numbers, so every field can carry it.
const EVIL = '<script>alert(1)</script><img src=x onerror=alert(2)>{{7*7}}';

function render(documentType: string, version: string, data: unknown): string {
  const t = lookupTemplate(documentType, version);
  assert.ok(t.ok, 'template should exist');
  const c = checkData(t.def, data);
  assert.ok(c.ok, c.ok ? '' : c.message);
  return t.def.html(c.data, { ...ctx, templateVersion: version });
}

const invoiceData = (mutate?: (d: any) => void): Record<string, unknown> => {
  const d = structuredClone(invoiceToEnvelope(makeInvoice(5, 1)).document.data) as any;
  mutate?.(d);
  return d;
};
const poData = (mutate?: (d: any) => void): Record<string, unknown> => {
  const d = structuredClone(purchaseOrderToEnvelope(makePurchaseOrder(5, 1)).document.data) as any;
  mutate?.(d);
  return d;
};

describe('registry', () => {
  it('knows both document types and their versions', () => {
    assert.ok(lookupTemplate('tax_invoice', 'invoice-gst@0.1.0').ok);
    assert.ok(lookupTemplate('purchase_order', 'purchase-order@0.1.0').ok);
  });
  it('says precisely why a template is unavailable', () => {
    const a = lookupTemplate('credit_note', 'x@1.0.0');
    assert.deepEqual(a.ok ? null : a.code, 'unsupported_document_type');
    const b = lookupTemplate('purchase_order', 'invoice-gst@0.1.0');
    assert.equal(b.ok ? null : b.code, 'unsupported_template_version');
    assert.match(b.ok ? '' : b.message, /purchase-order@0\.1\.0/);
  });
  it('accepts the fixtures and rejects data meant for the other template', () => {
    const inv = lookupTemplate('tax_invoice', 'invoice-gst@0.1.0');
    const po = lookupTemplate('purchase_order', 'purchase-order@0.1.0');
    assert.ok(inv.ok && po.ok);
    if (!inv.ok || !po.ok) return;
    assert.ok(checkData(inv.def, invoiceData()).ok);
    assert.ok(checkData(po.def, poData()).ok);
    const wrong = checkData(po.def, invoiceData());
    assert.equal(wrong.ok, false);
    assert.match(wrong.ok ? '' : wrong.message, /purchase_order data at poNo/);
  });
  it('names the offending field', () => {
    const t = lookupTemplate('purchase_order', 'purchase-order@0.1.0');
    assert.ok(t.ok);
    if (!t.ok) return;
    const c = checkData(t.def, poData((d) => { d.items[2].qty = 'many'; }));
    assert.equal(c.ok, false);
    assert.match(c.ok ? '' : c.message, /items\.2\.qty/);
  });
});

describe('templates', () => {
  it('render the document number, parties, and Indian-formatted amounts', () => {
    const inv = makeInvoice(5, 1);
    const html = render('tax_invoice', 'invoice-gst@0.1.0', invoiceData());
    assert.ok(html.includes(inv.invoiceNo));
    assert.ok(html.includes(inv.buyer.name));
    assert.match(html, /\d{1,2},\d{2},\d{3}\.\d{2}|\d{1,3},\d{3}\.\d{2}/, 'en-IN grouping');
    assert.ok(html.includes('Data as of 12-Oct-2026 14:32:07 IST'));

    const po = makePurchaseOrder(5, 1);
    const pHtml = render('purchase_order', 'purchase-order@0.1.0', poData());
    assert.ok(pHtml.includes(po.poNo));
    assert.ok(pHtml.includes(po.vendor.name));
    assert.ok(pHtml.includes('PURCHASE ORDER'));
    assert.ok(pHtml.includes('Data as of 12-Oct-2026 14:32:07 IST'));
    assert.equal((pHtml.match(/<tr>\s*<td class="c">\d+<\/td>/g) ?? []).length, 5, 'one table row per line item');
  });

  it('escape customer-supplied text in every field a customer controls (invoice)', () => {
    const html = render('tax_invoice', 'invoice-gst@0.1.0', invoiceData((d) => {
      d.invoiceNo = EVIL; d.placeOfSupply = EVIL; d.seller.name = EVIL; d.buyer.name = EVIL;
      d.buyer.addressLines = [EVIL]; d.items[0].description = EVIL;
      d.amountInWords = EVIL; d.bank.name = EVIL; d.terms = [EVIL];
    }));
    assertInert(html);
  });

  it('escape customer-supplied text in every field a customer controls (purchase order)', () => {
    const html = render('purchase_order', 'purchase-order@0.1.0', poData((d) => {
      d.poNo = EVIL; d.vendor.name = EVIL; d.buyer.addressLines = [EVIL]; d.shipToLines = [EVIL];
      d.items[0].description = EVIL; d.paymentTerms = EVIL; d.deliveryTerms = EVIL;
      d.notes = [EVIL]; d.preparedBy = EVIL; d.amountInWords = EVIL;
    }));
    assertInert(html);
  });

  it('never use unescaped output ({{{ }}}) anywhere', () => {
    for (const f of readdirSync(new URL('.', import.meta.url)).filter((x) => x.endsWith('.hbs'))) {
      assert.ok(!readFileSync(new URL(f, import.meta.url), 'utf8').includes('{{{'), `${f} uses {{{ }}}`);
    }
  });
});

function assertInert(html: string): void {
  // `onerror=` may legitimately appear as escaped TEXT; what must not exist is live markup.
  for (const raw of ['<script', '<img src=x']) {
    assert.ok(!html.includes(raw), `live markup "${raw}" reached the page`);
  }
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'text should be shown, escaped');
  assert.ok(html.includes('{{7*7}}'), 'a template expression in data must stay literal, not be evaluated');
}
