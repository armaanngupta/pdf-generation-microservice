import { z } from 'zod';

// What the invoice template needs, as sent by Django in DocumentEnvelope.data. Money is
// integer paise. documentType / templateVersion live on the envelope and capturedAt on the
// request provenance, so none of the three appear here (and none feed the content hash).
const Party = z.object({
  name: z.string().min(1).max(200),
  gstin: z.string().min(1).max(20),
  addressLines: z.array(z.string().max(200)).max(6),
  state: z.string().max(60),
  stateCode: z.string().max(4),
});

const LineItem = z.object({
  slNo: z.number().int().positive(),
  description: z.string().max(500),
  hsn: z.string().max(12),
  qty: z.number().nonnegative(),
  unit: z.string().max(12),
  ratePaise: z.number().int().nonnegative(),
  discountPct: z.number().min(0).max(100),
  taxablePaise: z.number().int().nonnegative(),
  cgstRatePct: z.number().min(0).max(50),
  cgstPaise: z.number().int().nonnegative(),
  sgstRatePct: z.number().min(0).max(50),
  sgstPaise: z.number().int().nonnegative(),
  totalPaise: z.number().int().nonnegative(),
});

export const InvoiceData = z.object({
  invoiceNo: z.string().min(1).max(64),
  invoiceDate: z.string().min(1).max(32),
  placeOfSupply: z.string().max(80),
  seller: Party,
  buyer: Party,
  items: z.array(LineItem).min(1),
  totals: z.object({
    taxablePaise: z.number().int(),
    cgstPaise: z.number().int(),
    sgstPaise: z.number().int(),
    roundOffPaise: z.number().int(),
    grandTotalPaise: z.number().int(),
  }),
  amountInWords: z.string().max(300),
  bank: z.object({
    name: z.string().max(100),
    accountNo: z.string().max(40),
    ifsc: z.string().max(20),
    branch: z.string().max(100),
  }),
  terms: z.array(z.string().max(300)).max(20),
});
export type InvoiceData = z.infer<typeof InvoiceData>;

/** Template versions this build can render. Unknown versions fail permanently, not retried. */
export const SUPPORTED_INVOICE_TEMPLATES = ['invoice-gst@0.1.0'] as const;
