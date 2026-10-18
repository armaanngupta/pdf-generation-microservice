import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Config } from '../config.js';
import {
  type DocumentPlan,
  type Lane,
  customerActiveJobs,
  enqueueRequest,
  estimateEtaSeconds,
  findRequestByKey,
  queueDepth,
} from '../db/repo.js';
import { canonicalJson, contentHash } from '../shared/hash.js';
import { rowCount } from '../shared/envelope.js';
import type { DocumentEnvelope, Provenance } from '../shared/schemas.js';
import { type Storage, manifestKey, snapshotKey } from '../storage/storage.js';
import { InvoiceData, SUPPORTED_INVOICE_TEMPLATES } from '../templates/invoice-schema.js';

export interface SubmitDeps {
  pool: pg.Pool;
  storage: Storage;
  cfg: Config;
}

export interface SubmitInput {
  kind: 'single' | 'bulk';
  customerId: string;
  idempotencyKey: string;
  provenance: Provenance;
  documents: DocumentEnvelope[];
}

export type SubmitOutcome =
  | { kind: 'accepted'; requestId: string; replayed: boolean; lane: Lane; etaSeconds: number | null }
  | { kind: 'rejected'; status: 422; code: string; message: string; docId?: string }
  | { kind: 'busy'; scope: 'bulk' | 'all'; retryAfterSeconds: number }
  | { kind: 'conflict' };

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await fn(item);
    }
  });
  await Promise.all(lanes);
}

/** Cheap structural checks that do not need the database. */
export function validateDocuments(documents: DocumentEnvelope[], cfg: Config): SubmitOutcome | null {
  for (const d of documents) {
    if (d.documentType !== 'tax_invoice') {
      return {
        kind: 'rejected', status: 422, code: 'unsupported_document_type', docId: d.docId,
        message: `document type ${d.documentType} has no template in this build`,
      };
    }
    if (!(SUPPORTED_INVOICE_TEMPLATES as readonly string[]).includes(d.templateVersion)) {
      return {
        kind: 'rejected', status: 422, code: 'unsupported_template_version', docId: d.docId,
        message: `template ${d.templateVersion} is not available (supported: ${SUPPORTED_INVOICE_TEMPLATES.join(', ')})`,
      };
    }
    const rows = rowCount(d);
    if (rows > cfg.MAX_ROWS) {
      return {
        kind: 'rejected', status: 422, code: 'document_too_large', docId: d.docId,
        message: `document has ${rows} line items; the limit is ${cfg.MAX_ROWS}. Split it into several documents`,
      };
    }
    const parsed = InvoiceData.safeParse(d.data);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return {
        kind: 'rejected', status: 422, code: 'invalid_document', docId: d.docId,
        message: `invalid invoice data at ${first ? first.path.join('.') : '?'}: ${first?.message ?? 'unknown'}`,
      };
    }
  }
  return null;
}

export async function submit(deps: SubmitDeps, input: SubmitInput): Promise<SubmitOutcome> {
  const { pool, storage, cfg } = deps;
  const lane: Lane = input.kind === 'single' ? 'interactive' : 'bulk';

  const payloadHash = createHash('sha256')
    .update(
      canonicalJson({
        kind: input.kind,
        customerId: input.customerId,
        provenance: input.provenance,
        documents: input.documents,
      }),
    )
    .digest('hex');

  // Idempotent replay first: a retry must get its original answer even if we are busy now.
  const existing = await findRequestByKey(pool, input.customerId, input.idempotencyKey);
  if (existing) {
    if (existing.payload_hash !== payloadHash) return { kind: 'conflict' };
    return { kind: 'accepted', requestId: existing.id, replayed: true, lane, etaSeconds: null };
  }

  const invalid = validateDocuments(input.documents, cfg);
  if (invalid) return invalid;

  // Admission control (09 §D.3): shed bulk first, protect interactive.
  const depth = await queueDepth(pool);
  const total = depth.interactive + depth.bulk;
  const incoming = input.documents.length;
  const retryAfter = async (): Promise<number> => {
    const eta = await estimateEtaSeconds(pool, lane, cfg.WORKER_CONCURRENCY);
    return Math.min(300, Math.max(5, eta === null ? 30 : Math.ceil(eta / 4)));
  };
  if (total + incoming > cfg.DEPTH_HARD_CAP) {
    return { kind: 'busy', scope: 'all', retryAfterSeconds: await retryAfter() };
  }
  if (input.kind === 'bulk' && total >= cfg.DEPTH_BULK_REJECT) {
    return { kind: 'busy', scope: 'bulk', retryAfterSeconds: await retryAfter() };
  }
  if ((await customerActiveJobs(pool, input.customerId)) + incoming > cfg.PER_CUSTOMER_MAX_ACTIVE) {
    return { kind: 'busy', scope: 'all', retryAfterSeconds: await retryAfter() };
  }

  // Content-addressed snapshots, written BEFORE the job rows (a crash in between leaves an
  // orphan object, never a job without its input).
  const plans: (DocumentPlan & { doc: DocumentEnvelope })[] = input.documents.map((doc, i) => {
    const rows = rowCount(doc);
    return {
      doc,
      docId: doc.docId,
      docIndex: i,
      contentHash: contentHash(doc),
      complexityScore: rows,
      exclusive: rows >= cfg.EXCLUSIVE_ROWS,
    };
  });
  await mapLimit(plans, 8, async (p) => {
    const key = snapshotKey(p.contentHash);
    if (await storage.exists(key)) return;
    const body = canonicalJson({ documentType: p.doc.documentType, templateVersion: p.doc.templateVersion, data: p.doc.data });
    await storage.put(key, Buffer.from(body, 'utf8'));
  });
  const mKey = manifestKey(payloadHash);
  await storage.put(
    mKey,
    Buffer.from(
      canonicalJson({
        kind: input.kind,
        customerId: input.customerId,
        provenance: input.provenance,
        payloadHash,
        documents: plans.map((p) => ({ docId: p.docId, contentHash: p.contentHash })),
      }),
      'utf8',
    ),
  );

  const result = await enqueueRequest(pool, {
    kind: input.kind,
    customerId: input.customerId,
    idempotencyKey: input.idempotencyKey,
    payloadHash,
    manifestKey: mKey,
    capturedAt: input.provenance.capturedAt,
    dbTxid: input.provenance.dbTxid,
    sourceVersions: input.provenance.sourceVersions,
    lane,
    deadlineSeconds: cfg.REQUEST_DEADLINE_SECONDS,
    docs: plans.map(({ docId, docIndex, contentHash: h, complexityScore, exclusive }) => ({
      docId, docIndex, contentHash: h, complexityScore, exclusive,
    })),
  });
  if (result.outcome === 'conflict') return { kind: 'conflict' };
  const etaSeconds = await estimateEtaSeconds(pool, lane, cfg.WORKER_CONCURRENCY);
  return { kind: 'accepted', requestId: result.requestId, replayed: result.outcome === 'replayed', lane, etaSeconds };
}
