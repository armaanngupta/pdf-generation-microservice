import type { InvoiceSnapshot, LineItem, Party, PoLineItem, PurchaseOrderSnapshot } from './types.js';

// Deterministic PRNG so every benchmark run renders identical documents.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, xs: readonly T[]): T {
  const x = xs[Math.floor(rand() * xs.length)];
  if (x === undefined) throw new Error('pick() from empty list');
  return x;
}

const PRODUCTS = [
  'Stainless steel hex bolt M12 x 60 mm, grade A2-70',
  'Industrial bearing 6205-2RS, sealed, deep groove',
  'Hydraulic hose assembly 1/2 in, 3000 PSI, with JIC fittings',
  'MS flat bar 50 x 6 mm, hot rolled, 6 m length',
  'Copper lug 35 sq mm, tinned, crimp type',
  'Solenoid valve 24 V DC, 2/2 way, brass body',
  'V-belt B-68, oil resistant',
  'Cotton waste cloth, white, bale of 10 kg',
] as const;
const UNITS = ['NOS', 'KG', 'MTR', 'SET', 'BOX'] as const;
const RATES_PCT = [5, 12, 18, 28] as const;

const SELLER: Party = {
  name: 'Shree Ganesh Industrial Supplies Pvt. Ltd.',
  gstin: '27AABCS1234F1Z5',
  addressLines: ['Plot 42, MIDC Bhosari', 'Pune, Maharashtra 411026'],
  state: 'Maharashtra',
  stateCode: '27',
};
const BUYER: Party = {
  name: 'Kaveri Engineering Works',
  gstin: '27AAECK5678M1ZP',
  addressLines: ['Gat No. 118, Chakan Industrial Area', 'Pune, Maharashtra 410501'],
  state: 'Maharashtra',
  stateCode: '27',
};

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen',
  'Eighteen', 'Nineteen',
] as const;
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'] as const;

function below100(n: number): string {
  if (n < 20) return ONES[n] ?? '';
  const t = TENS[Math.floor(n / 10)] ?? '';
  const o = ONES[n % 10] ?? '';
  return o ? `${t} ${o}` : t;
}
function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h] ?? ''} Hundred`);
  if (r) parts.push(below100(r));
  return parts.join(' ');
}

/** Indian numbering (lakh/crore) amount in words, for a rupee+paise integer amount. */
export function amountInWords(paise: number): string {
  const rupees = Math.floor(paise / 100);
  const ps = paise % 100;
  if (rupees === 0 && ps === 0) return 'Zero Rupees Only';
  const crore = Math.floor(rupees / 10_000_000);
  const lakh = Math.floor((rupees % 10_000_000) / 100_000);
  const thousand = Math.floor((rupees % 100_000) / 1000);
  const rest = rupees % 1000;
  const parts: string[] = [];
  if (crore) parts.push(`${below1000(crore)} Crore`);
  if (lakh) parts.push(`${below100(lakh)} Lakh`);
  if (thousand) parts.push(`${below100(thousand)} Thousand`);
  if (rest) parts.push(below1000(rest));
  let out = `${parts.join(' ') || 'Zero'} Rupees`; // 15 paise -> "Zero Rupees and Fifteen Paise Only"
  if (ps) out += ` and ${below100(ps)} Paise`;
  return `${out} Only`;
}

export function makeInvoice(rowCount: number, seed = 1): InvoiceSnapshot {
  const rand = mulberry32(seed + rowCount * 7919);
  const items: LineItem[] = [];
  let taxable = 0;
  let cgst = 0;
  let sgst = 0;
  for (let i = 1; i <= rowCount; i++) {
    const qty = 1 + Math.floor(rand() * 200);
    const ratePaise = 5_000 + Math.floor(rand() * 2_000_000);
    const discountPct = pick(rand, [0, 0, 0, 2, 5, 10] as const);
    const taxablePaise = Math.round((qty * ratePaise * (100 - discountPct)) / 100);
    const gstPct = pick(rand, RATES_PCT);
    const half = gstPct / 2;
    const cgstPaise = Math.round((taxablePaise * half) / 100);
    const sgstPaise = Math.round((taxablePaise * half) / 100);
    items.push({
      slNo: i,
      description: pick(rand, PRODUCTS),
      hsn: String(7300 + Math.floor(rand() * 1000)).padStart(4, '0') + '90',
      qty,
      unit: pick(rand, UNITS),
      ratePaise,
      discountPct,
      taxablePaise,
      cgstRatePct: half,
      cgstPaise,
      sgstRatePct: half,
      sgstPaise,
      totalPaise: taxablePaise + cgstPaise + sgstPaise,
    });
    taxable += taxablePaise;
    cgst += cgstPaise;
    sgst += sgstPaise;
  }
  const gross = taxable + cgst + sgst;
  const grand = Math.round(gross / 100) * 100;
  return {
    documentType: 'tax_invoice',
    templateVersion: 'invoice-gst@0.1.0',
    invoiceNo: `INV/2026-27/${String(10_000 + rowCount).padStart(6, '0')}`,
    invoiceDate: '2026-10-12',
    placeOfSupply: 'Maharashtra (27)',
    seller: SELLER,
    buyer: BUYER,
    items,
    totals: {
      taxablePaise: taxable,
      cgstPaise: cgst,
      sgstPaise: sgst,
      roundOffPaise: grand - gross,
      grandTotalPaise: grand,
    },
    amountInWords: amountInWords(grand),
    bank: {
      name: 'State Bank of India',
      accountNo: '39012345678',
      ifsc: 'SBIN0001234',
      branch: 'Bhosari, Pune',
    },
    terms: [
      'Goods once sold will not be taken back or exchanged.',
      'Interest @ 18% p.a. will be charged on overdue payments.',
      'Subject to Pune jurisdiction only.',
      'This is a computer generated invoice.',
    ],
    // Fixed so repeated renders are comparable (the determinism check needs this).
    capturedAt: '2026-10-12T14:32:07+05:30',
  };
}

export function makePurchaseOrder(rowCount: number, seed = 1): PurchaseOrderSnapshot {
  const rand = mulberry32(seed * 31 + rowCount * 104729);
  const items: PoLineItem[] = [];
  let taxable = 0;
  let gst = 0;
  for (let i = 1; i <= rowCount; i++) {
    const qty = 1 + Math.floor(rand() * 500);
    const ratePaise = 3_000 + Math.floor(rand() * 1_500_000);
    const discountPct = pick(rand, [0, 0, 2, 5, 8] as const);
    const taxablePaise = Math.round((qty * ratePaise * (100 - discountPct)) / 100);
    const gstRatePct = pick(rand, RATES_PCT);
    const gstPaise = Math.round((taxablePaise * gstRatePct) / 100);
    items.push({
      slNo: i,
      description: pick(rand, PRODUCTS),
      hsn: String(7300 + Math.floor(rand() * 1000)).padStart(4, '0') + '90',
      qty,
      unit: pick(rand, UNITS),
      ratePaise,
      discountPct,
      taxablePaise,
      gstRatePct,
      gstPaise,
      totalPaise: taxablePaise + gstPaise,
    });
    taxable += taxablePaise;
    gst += gstPaise;
  }
  const gross = taxable + gst;
  const grand = Math.round(gross / 100) * 100;
  return {
    documentType: 'purchase_order',
    templateVersion: 'purchase-order@0.1.0',
    poNo: `PO/2026-27/${String(20_000 + rowCount).padStart(6, '0')}`,
    poDate: '2026-10-12',
    expectedDelivery: '2026-10-30',
    buyer: BUYER,
    vendor: SELLER,
    shipToLines: ['Gat No. 118, Chakan Industrial Area', 'Pune, Maharashtra 410501', 'Attn: Stores'],
    items,
    totals: { taxablePaise: taxable, gstPaise: gst, roundOffPaise: grand - gross, grandTotalPaise: grand },
    amountInWords: amountInWords(grand),
    paymentTerms: '30 days from receipt of goods and a correct tax invoice',
    deliveryTerms: 'Delivery at buyer premises; transit insurance in the vendor scope',
    notes: ['Quote the PO number on every invoice and challan.', 'Material to be supplied with test certificates.'],
    preparedBy: 'Purchase Dept.',
    capturedAt: '2026-10-12T14:32:07+05:30',
  };
}
