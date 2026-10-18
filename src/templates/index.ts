import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Handlebars from 'handlebars';
import type { InvoiceSnapshot, PurchaseOrderSnapshot } from '../shared/types.js';

const here = dirname(fileURLToPath(import.meta.url));

// Isolated instance so helpers don't leak into the global Handlebars environment.
const hbs = Handlebars.create();
const inrFmt = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
hbs.registerHelper('inr', (paise: unknown) => inrFmt.format(Number(paise) / 100));

const load = (file: string): string => readFileSync(join(here, file), 'utf8');

// {{ }} auto-escapes; never use {{{ }}} for customer-supplied strings (04 C7).
// templates.test.ts fails if a template stops escaping.
const invoiceTemplate = hbs.compile<InvoiceSnapshot>(load('invoice-gst.hbs'));
const purchaseOrderTemplate = hbs.compile<PurchaseOrderSnapshot>(load('purchase-order.hbs'));

export function renderInvoiceHtml(invoice: InvoiceSnapshot): string {
  return invoiceTemplate(invoice);
}

export function renderPurchaseOrderHtml(po: PurchaseOrderSnapshot): string {
  return purchaseOrderTemplate(po);
}
