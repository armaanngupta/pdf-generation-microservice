import { z } from 'zod';

// API contract between the Django client library and the PDF service (09 §D, 02 §I).
// Provenance (capturedAt, dbTxid, sourceVersions) is deliberately separate from the
// document `data`: only template version + data feed the content hash, so identical
// content dedupes even though every request has a different capture time.

export const MAX_BULK_DOCUMENTS = 100;
export const DOCUMENT_TYPES = ['tax_invoice', 'purchase_order'] as const;
export const LANES = ['interactive', 'bulk'] as const;

export const TemplateVersion = z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/, 'expected name@x.y.z');

export const DocumentEnvelope = z
  .object({
    docId: z.string().min(1).max(128),
    documentType: z.enum(DOCUMENT_TYPES),
    templateVersion: TemplateVersion,
    /** Validated against the template-specific schema at render time. */
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export type DocumentEnvelope = z.infer<typeof DocumentEnvelope>;

export const Provenance = z
  .object({
    capturedAt: z.string().datetime({ offset: true }),
    dbTxid: z.string().max(64).optional(),
    sourceVersions: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type Provenance = z.infer<typeof Provenance>;

/** Sent as the `Idempotency-Key` header. */
export const IdempotencyKey = z.string().min(8).max(128);

export const SingleRenderRequest = z
  .object({
    customerId: z.string().min(1).max(64),
    provenance: Provenance,
    document: DocumentEnvelope,
  })
  .strict();
export type SingleRenderRequest = z.infer<typeof SingleRenderRequest>;

export const BulkRenderRequest = z
  .object({
    customerId: z.string().min(1).max(64),
    provenance: Provenance,
    documents: z.array(DocumentEnvelope).min(1).max(MAX_BULK_DOCUMENTS),
  })
  .strict()
  .superRefine((req, ctx) => {
    const seen = new Set<string>();
    req.documents.forEach((d, i) => {
      if (seen.has(d.docId)) {
        ctx.addIssue({ code: 'custom', path: ['documents', i, 'docId'], message: `duplicate docId ${d.docId}` });
      }
      seen.add(d.docId);
    });
  });
export type BulkRenderRequest = z.infer<typeof BulkRenderRequest>;

// ---- Responses ------------------------------------------------------------------

export const JOB_STATUSES = ['queued', 'running', 'done', 'permanent_failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const REQUEST_STATUSES = ['queued', 'running', 'done', 'partial', 'failed'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** 200: the render finished inside the `wait` window. */
export const RenderReady = z.object({
  status: z.literal('ready'),
  documentId: z.string().uuid(),
  downloadUrl: z.string().url(),
});
/** 202: accepted; poll GET /v1/jobs/{id}. ETA comes from the OBSERVED completion rate. */
export const RenderAccepted = z.object({
  status: z.literal('accepted'),
  requestId: z.string().uuid(),
  etaSeconds: z.number().int().nonnegative().nullable(),
});
/** 429: backpressure (09 §D.3). The client must retry with backoff + jitter. */
export const Backpressure = z.object({
  status: z.literal('busy'),
  retryAfterSeconds: z.number().int().positive(),
  scope: z.enum(['bulk', 'all']),
});

export const JobView = z.object({
  docId: z.string(),
  status: z.enum(JOB_STATUSES),
  documentId: z.string().uuid().nullable(),
  downloadUrl: z.string().url().nullable(),
  errorCode: z.string().nullable(),
});
export const RequestView = z.object({
  requestId: z.string().uuid(),
  status: z.enum(REQUEST_STATUSES),
  total: z.number().int(),
  counts: z.object({
    queued: z.number().int(),
    running: z.number().int(),
    done: z.number().int(),
    permanentFailed: z.number().int(),
  }),
  etaSeconds: z.number().int().nonnegative().nullable(),
  capturedAt: z.string(),
  jobs: z.array(JobView),
});
export type RequestView = z.infer<typeof RequestView>;
