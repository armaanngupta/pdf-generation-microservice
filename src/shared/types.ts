// Snapshot shapes the PDF service renders from. Money is integer paise throughout:
// floats drift, and the PDF is a compliance artefact.

export interface Party {
  name: string;
  gstin: string;
  addressLines: string[];
  state: string;
  stateCode: string;
}

export interface LineItem {
  slNo: number;
  description: string;
  hsn: string;
  qty: number;
  unit: string;
  ratePaise: number;
  discountPct: number;
  taxablePaise: number;
  cgstRatePct: number;
  cgstPaise: number;
  sgstRatePct: number;
  sgstPaise: number;
  totalPaise: number;
}

export interface InvoiceSnapshot {
  documentType: 'tax_invoice';
  templateVersion: string;
  invoiceNo: string;
  invoiceDate: string;
  placeOfSupply: string;
  seller: Party;
  buyer: Party;
  items: LineItem[];
  totals: {
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
  };
  amountInWords: string;
  bank: { name: string; accountNo: string; ifsc: string; branch: string };
  terms: string[];
  /** Provenance only. Must NOT feed the content hash (09 D.5). */
  capturedAt: string;
  /** Render-time only (footer QR); never part of the document data or its hash. */
  verifyUrl?: string;
  qrDataUri?: string;
}

export interface PoLineItem {
  slNo: number;
  description: string;
  hsn: string;
  qty: number;
  unit: string;
  ratePaise: number;
  discountPct: number;
  taxablePaise: number;
  gstRatePct: number;
  gstPaise: number;
  totalPaise: number;
}

export interface PurchaseOrderSnapshot {
  documentType: 'purchase_order';
  templateVersion: string;
  poNo: string;
  poDate: string;
  expectedDelivery: string;
  buyer: Party;
  vendor: Party;
  shipToLines: string[];
  items: PoLineItem[];
  totals: { taxablePaise: number; gstPaise: number; roundOffPaise: number; grandTotalPaise: number };
  amountInWords: string;
  paymentTerms: string;
  deliveryTerms: string;
  notes: string[];
  preparedBy: string;
  /** Provenance only. Must NOT feed the content hash (09 §D.5). */
  capturedAt: string;
  /** Render-time only (footer QR); never part of the document data or its hash. */
  verifyUrl?: string;
  qrDataUri?: string;
}
