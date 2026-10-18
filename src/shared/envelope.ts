import type { DocumentEnvelope, Provenance } from './schemas.js';
import type { InvoiceSnapshot } from './types.js';

/**
 * Splits a fixture invoice into what Django would send: the envelope (template + hashed
 * data) and the provenance (capture time, kept out of the content hash). Used by tests and
 * the Django-client stub.
 */
export function invoiceToEnvelope(
  inv: InvoiceSnapshot,
  docId: string = inv.invoiceNo,
): { document: DocumentEnvelope; provenance: Provenance } {
  const { documentType, templateVersion, capturedAt, ...data } = inv;
  return {
    document: { docId, documentType, templateVersion, data: data as unknown as Record<string, unknown> },
    provenance: { capturedAt },
  };
}

/** Number of line items a document carries (0 when the data has no `items` array). */
export function rowCount(doc: Pick<DocumentEnvelope, 'data'>): number {
  const items = doc.data['items'];
  return Array.isArray(items) ? items.length : 0;
}
