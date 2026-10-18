import { z } from 'zod';

// Purchase order data as sent by Django in DocumentEnvelope.data. Money is integer paise.
// documentType / templateVersion live on the envelope and capturedAt on the provenance.
const Party = z.object({
  name: z.string().min(1).max(200),
  gstin: z.string().min(1).max(20),
  addressLines: z.array(z.string().max(200)).max(6),
  state: z.string().max(60),
  stateCode: z.string().max(4),
});

const PoLineItem = z.object({
  slNo: z.number().int().positive(),
  description: z.string().max(500),
  hsn: z.string().max(12),
  qty: z.number().nonnegative(),
  unit: z.string().max(12),
  ratePaise: z.number().int().nonnegative(),
  discountPct: z.number().min(0).max(100),
  taxablePaise: z.number().int().nonnegative(),
  gstRatePct: z.number().min(0).max(50),
  gstPaise: z.number().int().nonnegative(),
  totalPaise: z.number().int().nonnegative(),
});

export const PurchaseOrderData = z.object({
  poNo: z.string().min(1).max(64),
  poDate: z.string().min(1).max(32),
  expectedDelivery: z.string().min(1).max(32),
  buyer: Party,
  vendor: Party,
  shipToLines: z.array(z.string().max(200)).max(6),
  items: z.array(PoLineItem).min(1),
  totals: z.object({
    taxablePaise: z.number().int(),
    gstPaise: z.number().int(),
    roundOffPaise: z.number().int(),
    grandTotalPaise: z.number().int(),
  }),
  amountInWords: z.string().max(300),
  paymentTerms: z.string().max(300),
  deliveryTerms: z.string().max(300),
  notes: z.array(z.string().max(400)).max(20),
  preparedBy: z.string().max(100),
});
export type PurchaseOrderData = z.infer<typeof PurchaseOrderData>;

export const SUPPORTED_PO_TEMPLATES = ['purchase-order@0.1.0'] as const;
