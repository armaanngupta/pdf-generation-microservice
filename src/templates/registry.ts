import type { z } from 'zod';
import { renderInvoiceHtml, renderPurchaseOrderHtml } from './index.js';
import { InvoiceData, SUPPORTED_INVOICE_TEMPLATES } from './invoice-schema.js';
import { PurchaseOrderData, SUPPORTED_PO_TEMPLATES } from './po-schema.js';

export interface RenderContext {
  templateVersion: string;
  /** Already formatted for the footer ("12-Oct-2026 14:32:07 IST"). */
  capturedAt: string;
  /** Footer verification link and its QR (an inline SVG data URI). Optional: previews and the
   *  benchmark harness render without them and the template simply omits the block. */
  verifyUrl?: string;
  qrDataUri?: string;
}

export interface TemplateDef {
  documentType: string;
  versions: readonly string[];
  schema: z.ZodType<unknown>;
  html(data: unknown, ctx: RenderContext): string;
}

/**
 * The one place that says which document types and template versions this build can render.
 * Submit-time validation, both renderers and the tests all go through it, so a new template
 * is added here and nowhere else.
 */
const TEMPLATES: readonly TemplateDef[] = [
  {
    documentType: 'tax_invoice',
    versions: SUPPORTED_INVOICE_TEMPLATES,
    schema: InvoiceData,
    html: (data, ctx) =>
      renderInvoiceHtml({
        ...(data as InvoiceData),
        documentType: 'tax_invoice',
        templateVersion: ctx.templateVersion,
        capturedAt: ctx.capturedAt,
        ...(ctx.verifyUrl && ctx.qrDataUri ? { verifyUrl: ctx.verifyUrl, qrDataUri: ctx.qrDataUri } : {}),
      }),
  },
  {
    documentType: 'purchase_order',
    versions: SUPPORTED_PO_TEMPLATES,
    schema: PurchaseOrderData,
    html: (data, ctx) =>
      renderPurchaseOrderHtml({
        ...(data as PurchaseOrderData),
        documentType: 'purchase_order',
        templateVersion: ctx.templateVersion,
        capturedAt: ctx.capturedAt,
        ...(ctx.verifyUrl && ctx.qrDataUri ? { verifyUrl: ctx.verifyUrl, qrDataUri: ctx.qrDataUri } : {}),
      }),
  },
];

export type TemplateLookup =
  | { ok: true; def: TemplateDef }
  | { ok: false; code: 'unsupported_document_type' | 'unsupported_template_version'; message: string };

export function lookupTemplate(documentType: string, templateVersion: string): TemplateLookup {
  const def = TEMPLATES.find((t) => t.documentType === documentType);
  if (!def) {
    return { ok: false, code: 'unsupported_document_type', message: `document type ${documentType} has no template in this build` };
  }
  if (!def.versions.includes(templateVersion)) {
    return {
      ok: false,
      code: 'unsupported_template_version',
      message: `template ${templateVersion} is not available for ${documentType} (supported: ${def.versions.join(', ')})`,
    };
  }
  return { ok: true, def };
}

export type DataCheck = { ok: true; data: unknown } | { ok: false; message: string };

/** Validates `data` against the template's schema, naming the first offending field. */
export function checkData(def: TemplateDef, data: unknown): DataCheck {
  const parsed = def.schema.safeParse(data);
  if (parsed.success) return { ok: true, data: parsed.data };
  const first = parsed.error.issues[0];
  return { ok: false, message: `invalid ${def.documentType} data at ${first ? first.path.join('.') : '?'}: ${first?.message ?? 'unknown'}` };
}
