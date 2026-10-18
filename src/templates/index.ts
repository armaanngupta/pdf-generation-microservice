import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Handlebars from 'handlebars';
import type { InvoiceSnapshot } from '../shared/types.js';

const here = dirname(fileURLToPath(import.meta.url));

// Isolated instance so helpers don't leak into the global Handlebars environment.
const hbs = Handlebars.create();
const inrFmt = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
hbs.registerHelper('inr', (paise: unknown) => inrFmt.format(Number(paise) / 100));

// {{ }} auto-escapes; never use {{{ }}} for customer-supplied strings (04 C7).
const invoiceTemplate = hbs.compile<InvoiceSnapshot>(
  readFileSync(join(here, 'invoice-gst.hbs'), 'utf8'),
);

export function renderInvoiceHtml(invoice: InvoiceSnapshot): string {
  return invoiceTemplate(invoice);
}
