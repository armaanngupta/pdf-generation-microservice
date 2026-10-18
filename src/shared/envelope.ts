import type { DocumentEnvelope, Provenance } from './schemas.js';
import type { InvoiceSnapshot, PurchaseOrderSnapshot } from './types.js';

type Snapshot = InvoiceSnapshot | PurchaseOrderSnapshot;

/**
 * Splits a fixture document into what Django would send: the envelope (template + hashed
 * data) and the provenance (capture time, kept out of the content hash). Used by tests and
 * the Django-client stub.
 */
export function snapshotToEnvelope(
  snap: Snapshot,
  docId: string,
): { document: DocumentEnvelope; provenance: Provenance } {
  const { documentType, templateVersion, capturedAt, ...data } = snap;
  return {
    document: { docId, documentType, templateVersion, data: data as unknown as Record<string, unknown> },
    provenance: { capturedAt },
  };
}

export const invoiceToEnvelope = (inv: InvoiceSnapshot, docId: string = inv.invoiceNo) => snapshotToEnvelope(inv, docId);
export const purchaseOrderToEnvelope = (po: PurchaseOrderSnapshot, docId: string = po.poNo) => snapshotToEnvelope(po, docId);

/** Number of line items a document carries (0 when the data has no `items` array). */
export function rowCount(doc: Pick<DocumentEnvelope, 'data'>): number {
  const items = doc.data['items'];
  return Array.isArray(items) ? items.length : 0;
}
