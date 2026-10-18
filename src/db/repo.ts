import type pg from 'pg';
import type { JobStatus } from '../shared/schemas.js';
import { loadQueries } from './queries.js';

const Q = loadQueries();
const q = (name: string): string => {
  const sql = Q[name];
  if (!sql) throw new Error(`unknown query ${name}`);
  return sql;
};

export type Lane = 'interactive' | 'bulk';
type Db = pg.Pool | pg.PoolClient;

export interface JobRow {
  id: string;
  request_id: string;
  doc_id: string;
  doc_index: number;
  lane: Lane;
  content_hash: string;
  status: JobStatus;
  strategy: 'single_pass' | 'chunked' | 'chunked_no_images';
  complexity_score: number;
  exclusive: boolean;
  attempt: number;
  max_attempts: number;
  locked_by: string | null;
  document_id: string | null;
  error_code: string | null;
  error_message: string | null;
}

export interface RequestRow {
  id: string;
  customer_id: string;
  kind: 'single' | 'bulk';
  captured_at: Date;
  total_documents: number;
  deadline_at: Date | null;
  created_at: Date;
}

export interface DocumentRow {
  id: string;
  content_hash: string;
  s3_key: string;
  sha256: string;
  byte_size: string; // bigint arrives as a string
  template_version: string;
  renderer_version: string;
}

// ---- Enqueue --------------------------------------------------------------------

export interface DocumentPlan {
  docId: string;
  docIndex: number;
  contentHash: string;
  complexityScore: number;
  exclusive: boolean;
}

export interface EnqueueInput {
  kind: 'single' | 'bulk';
  customerId: string;
  idempotencyKey: string;
  payloadHash: string;
  manifestKey: string;
  capturedAt: string;
  dbTxid?: string | undefined;
  sourceVersions?: Record<string, string> | undefined;
  lane: Lane;
  deadlineSeconds: number;
  docs: DocumentPlan[];
}

export type EnqueueResult =
  | { outcome: 'created' | 'replayed'; requestId: string }
  | { outcome: 'conflict' };

/**
 * One transaction: the request row, and one job row per document. A document whose content
 * hash already has a rendered PDF is inserted as `done` (no render, no queue slot): that is
 * the idempotency / dedupe cache. A retry with the same (customer, key) and the same payload
 * returns the original request; the same key with a different payload is a conflict.
 * The caller must already have written the snapshot objects (S3 first, then this).
 */
export async function enqueueRequest(pool: pg.Pool, input: EnqueueInput): Promise<EnqueueResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const ins = await c.query<{ id: string }>(
      `INSERT INTO pdf.requests
         (customer_id, kind, idempotency_key, payload_hash, snapshot_s3_key, captured_at, db_txid,
          source_versions, total_documents, deadline_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.customerId,
        input.kind,
        input.idempotencyKey,
        input.payloadHash,
        input.manifestKey,
        input.capturedAt,
        input.dbTxid ?? null,
        input.sourceVersions ? JSON.stringify(input.sourceVersions) : null,
        input.docs.length,
        input.deadlineSeconds,
      ],
    );
    const created = ins.rows[0];
    if (!created) {
      const ex = await c.query<{ id: string; payload_hash: string }>(
        'SELECT id, payload_hash FROM pdf.requests WHERE customer_id = $1 AND idempotency_key = $2',
        [input.customerId, input.idempotencyKey],
      );
      await c.query('COMMIT');
      const row = ex.rows[0];
      if (!row) throw new Error('idempotency row vanished');
      return row.payload_hash === input.payloadHash ? { outcome: 'replayed', requestId: row.id } : { outcome: 'conflict' };
    }

    const hits = await c.query<{ id: string; content_hash: string }>(
      'SELECT id, content_hash FROM pdf.documents WHERE content_hash = ANY($1::text[])',
      [input.docs.map((d) => d.contentHash)],
    );
    const cached = new Map(hits.rows.map((r) => [r.content_hash, r.id]));

    await c.query(
      `INSERT INTO pdf.jobs
         (request_id, doc_id, doc_index, lane, content_hash, complexity_score, exclusive,
          status, document_id, finished_at)
       SELECT $1::uuid, d.doc_id, d.doc_index, $2::text, d.content_hash, d.score, d.exclusive,
              CASE WHEN d.document_id IS NULL THEN 'queued' ELSE 'done' END,
              d.document_id,
              CASE WHEN d.document_id IS NULL THEN NULL ELSE now() END
       FROM unnest($3::text[], $4::int[], $5::text[], $6::int[], $7::bool[], $8::uuid[])
            AS d(doc_id, doc_index, content_hash, score, exclusive, document_id)`,
      [
        created.id,
        input.lane,
        input.docs.map((d) => d.docId),
        input.docs.map((d) => d.docIndex),
        input.docs.map((d) => d.contentHash),
        input.docs.map((d) => d.complexityScore),
        input.docs.map((d) => d.exclusive),
        input.docs.map((d) => cached.get(d.contentHash) ?? null),
      ],
    );
    await c.query("SELECT pg_notify('pdf_jobs', '')"); // delivered on COMMIT: wakes idle workers
    await c.query('COMMIT');
    return { outcome: 'created', requestId: created.id };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

// ---- Reads for the API ------------------------------------------------------------

export async function getRequest(
  db: Db,
  requestId: string,
): Promise<{ request: RequestRow; jobs: JobRow[] } | null> {
  const r = await db.query<RequestRow>(
    'SELECT id, customer_id, kind, captured_at, total_documents, deadline_at, created_at FROM pdf.requests WHERE id = $1',
    [requestId],
  );
  const request = r.rows[0];
  if (!request) return null;
  const j = await db.query<JobRow>('SELECT * FROM pdf.jobs WHERE request_id = $1 ORDER BY doc_index', [requestId]);
  return { request, jobs: j.rows };
}

export async function getDocument(db: Db, id: string): Promise<DocumentRow | null> {
  const r = await db.query<DocumentRow>(
    'SELECT id, content_hash, s3_key, sha256, byte_size, template_version, renderer_version FROM pdf.documents WHERE id = $1',
    [id],
  );
  return r.rows[0] ?? null;
}

export async function queueDepth(db: Db): Promise<Record<Lane, number>> {
  const r = await db.query<{ lane: Lane; depth: string }>(q('queue_depth'));
  const out: Record<Lane, number> = { interactive: 0, bulk: 0 };
  for (const row of r.rows) out[row.lane] = Number(row.depth);
  return out;
}

export async function customerActiveJobs(db: Db, customerId: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pdf.jobs j JOIN pdf.requests r ON r.id = j.request_id
     WHERE r.customer_id = $1 AND j.status IN ('queued', 'running')`,
    [customerId],
  );
  return r.rows[0]?.n ?? 0;
}

/**
 * ETA from the OBSERVED service time (mean of the last 50 rendered completions, which
 * includes S3 and DB time), not a constant: PDFs/min = workers * 60 / mean seconds.
 * Null until at least 3 renders have completed: an honest "unknown" beats a made-up number.
 */
export async function estimateEtaSeconds(db: Db, lane: Lane, workers: number): Promise<number | null> {
  const r = await db.query<{ n: number; avg_s: number | null }>(
    `SELECT count(*)::int AS n, avg(extract(epoch FROM (finished_at - started_at)))::float8 AS avg_s
     FROM (SELECT finished_at, started_at FROM pdf.jobs
           WHERE status = 'done' AND attempt > 0 AND started_at IS NOT NULL
           ORDER BY finished_at DESC LIMIT 50) t`,
  );
  const row = r.rows[0];
  if (!row || row.n < 3 || !row.avg_s || row.avg_s <= 0) return null;
  const depth = await queueDepth(db);
  const ahead = lane === 'interactive' ? depth.interactive : depth.interactive + depth.bulk;
  const perMin = (workers * 60) / row.avg_s;
  return Math.ceil((ahead / perMin) * 60);
}

// ---- Worker operations ------------------------------------------------------------

export async function claimNext(db: Db, workerId: string, leaseSeconds: number): Promise<JobRow | null> {
  try {
    const r = await db.query<JobRow>(q('claim_next'), [workerId, leaseSeconds]);
    return r.rows[0] ?? null;
  } catch (e) {
    // Two workers raced for the single exclusive slot; the unique index said no. Try later.
    if ((e as { code?: string }).code === '23505') return null;
    throw e;
  }
}

export async function heartbeat(db: Db, jobId: string, workerId: string, leaseSeconds: number): Promise<boolean> {
  const r = await db.query(q('heartbeat'), [jobId, workerId, leaseSeconds]);
  return (r.rowCount ?? 0) > 0;
}

export async function completeJob(db: Db, jobId: string, workerId: string, documentId: string): Promise<boolean> {
  const r = await db.query(q('complete'), [jobId, workerId, documentId]);
  return (r.rowCount ?? 0) > 0;
}

export async function failJob(
  db: Db,
  jobId: string,
  workerId: string,
  code: string,
  message: string,
  retryable: boolean,
): Promise<'queued' | 'permanent_failed' | 'lost'> {
  const r = await db.query<{ status: 'queued' | 'permanent_failed' }>(q('fail'), [jobId, workerId, code, message, retryable]);
  return r.rows[0]?.status ?? 'lost';
}

export async function sweepExpiredLeases(db: Db): Promise<{ id: string; status: string }[]> {
  return (await db.query<{ id: string; status: string }>(q('sweep_expired_leases'))).rows;
}

export async function requestCapturedAt(db: Db, requestId: string): Promise<Date> {
  const r = await db.query<{ captured_at: Date }>('SELECT captured_at FROM pdf.requests WHERE id = $1', [requestId]);
  const row = r.rows[0];
  if (!row) throw new Error(`request ${requestId} not found`);
  return row.captured_at;
}

/**
 * Records a rendered PDF. UNIQUE(content_hash) makes this race-safe: if another worker
 * rendered identical content first, its row wins and is returned; ours is an orphan object.
 */
export async function upsertDocument(
  db: Db,
  d: { contentHash: string; s3Key: string; sha256: string; byteSize: number; templateVersion: string; rendererVersion: string },
): Promise<DocumentRow> {
  const r = await db.query<DocumentRow>(
    `INSERT INTO pdf.documents (content_hash, s3_key, sha256, byte_size, template_version, renderer_version)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (content_hash) DO UPDATE SET content_hash = EXCLUDED.content_hash
     RETURNING id, content_hash, s3_key, sha256, byte_size, template_version, renderer_version`,
    [d.contentHash, d.s3Key, d.sha256, d.byteSize, d.templateVersion, d.rendererVersion],
  );
  const row = r.rows[0];
  if (!row) throw new Error('document upsert returned no row');
  return row;
}

export async function appendLedger(db: Db, doc: DocumentRow, generatedAt: Date): Promise<void> {
  await db.query('SELECT * FROM pdf.append_ledger($1, $2, $3, $4, $5, $6, $7)', [
    doc.id,
    doc.sha256,
    doc.byte_size,
    generatedAt,
    doc.template_version,
    doc.renderer_version,
    doc.content_hash,
  ]);
}

// ---- More API lookups -------------------------------------------------------------

export async function findRequestByKey(
  db: Db,
  customerId: string,
  idempotencyKey: string,
): Promise<{ id: string; payload_hash: string } | null> {
  const r = await db.query<{ id: string; payload_hash: string }>(
    'SELECT id, payload_hash FROM pdf.requests WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, idempotencyKey],
  );
  return r.rows[0] ?? null;
}

export async function getDocuments(db: Db, ids: string[]): Promise<Map<string, DocumentRow>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<DocumentRow>(
    `SELECT id, content_hash, s3_key, sha256, byte_size, template_version, renderer_version
     FROM pdf.documents WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(r.rows.map((d) => [d.id, d]));
}

/** A customer may download a document only if one of its own jobs produced or reused it. */
export async function customerOwnsDocument(db: Db, customerId: string, documentId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM pdf.jobs j JOIN pdf.requests r ON r.id = j.request_id
     WHERE j.document_id = $1 AND r.customer_id = $2 LIMIT 1`,
    [documentId, customerId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function recentCounts(db: Db): Promise<{ rendered1h: number; failed1h: number }> {
  const r = await db.query<{ rendered: number; failed: number }>(
    `SELECT
       (SELECT count(*)::int FROM pdf.jobs WHERE status = 'done' AND attempt > 0 AND finished_at > now() - interval '1 hour') AS rendered,
       (SELECT count(*)::int FROM pdf.jobs WHERE status = 'permanent_failed' AND finished_at > now() - interval '1 hour') AS failed`,
  );
  return { rendered1h: r.rows[0]?.rendered ?? 0, failed1h: r.rows[0]?.failed ?? 0 };
}

// ---- Bundles ------------------------------------------------------------------------

export interface BundleEntry {
  docIndex: number;
  docId: string;
  filename: string;
  bytes: number;
  sha256: string;
}
export interface BundlePartRow {
  part_no: number;
  total_parts: number;
  s3_key: string;
  byte_size: string;
  sha256: string;
  entries: BundleEntry[];
}
export type BundleState = 'none' | 'building' | 'ready' | 'skipped' | 'failed';

export async function claimBundle(db: Db, leaseSeconds: number, maxAttempts: number): Promise<{ id: string; attempts: number } | null> {
  const r = await db.query<{ id: string; bundle_attempts: number }>(q('claim_bundle'), [leaseSeconds, maxAttempts]);
  const row = r.rows[0];
  return row ? { id: row.id, attempts: row.bundle_attempts } : null;
}

export async function extendBundleLease(db: Db, requestId: string, leaseSeconds: number): Promise<boolean> {
  return ((await db.query(q('extend_bundle_lease'), [requestId, leaseSeconds])).rowCount ?? 0) > 0;
}

export async function releaseBundle(
  db: Db, requestId: string, retryDelaySeconds: number, maxAttempts: number, error: string,
): Promise<'building' | 'failed' | 'lost'> {
  const r = await db.query<{ bundle_state: 'building' | 'failed' }>(q('release_bundle'), [requestId, retryDelaySeconds, maxAttempts, error]);
  return r.rows[0]?.bundle_state ?? 'lost';
}

export async function failStuckBundles(db: Db, maxAttempts: number): Promise<string[]> {
  return (await db.query<{ id: string }>(q('fail_stuck_bundles'), [maxAttempts])).rows.map((r) => r.id);
}

/** Parts are written and the request flips to ready/skipped in ONE transaction. */
export async function finishBundle(
  pool: pg.Pool, requestId: string, state: 'ready' | 'skipped',
  parts: { partNo: number; totalParts: number; s3Key: string; byteSize: number; sha256: string; entries: BundleEntry[] }[],
): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const lock = await c.query("SELECT 1 FROM pdf.requests WHERE id = $1 AND bundle_state = 'building' FOR UPDATE", [requestId]);
    if ((lock.rowCount ?? 0) === 0) {
      await c.query('ROLLBACK');
      return false; // someone else finished it, or it was failed
    }
    await c.query('DELETE FROM pdf.bundle_parts WHERE request_id = $1', [requestId]);
    for (const p of parts) {
      await c.query(
        `INSERT INTO pdf.bundle_parts (request_id, part_no, total_parts, s3_key, byte_size, sha256, entries)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [requestId, p.partNo, p.totalParts, p.s3Key, p.byteSize, p.sha256, JSON.stringify(p.entries)],
      );
    }
    await c.query(
      `UPDATE pdf.requests SET bundle_state = $2, bundle_lease_until = NULL, bundle_error = NULL, bundle_built_at = now()
       WHERE id = $1`,
      [requestId, state],
    );
    await c.query('COMMIT');
    return true;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function getBundle(
  db: Db, requestId: string,
): Promise<{ state: BundleState; error: string | null; builtAt: Date | null; parts: BundlePartRow[] }> {
  const r = await db.query<{ bundle_state: BundleState; bundle_error: string | null; bundle_built_at: Date | null }>(
    'SELECT bundle_state, bundle_error, bundle_built_at FROM pdf.requests WHERE id = $1', [requestId],
  );
  const row = r.rows[0];
  if (!row) throw new Error(`request ${requestId} not found`);
  const parts = await db.query<BundlePartRow>(
    'SELECT part_no, total_parts, s3_key, byte_size, sha256, entries FROM pdf.bundle_parts WHERE request_id = $1 ORDER BY part_no', [requestId],
  );
  return { state: row.bundle_state, error: row.bundle_error, builtAt: row.bundle_built_at, parts: parts.rows };
}

// ---- Verification (public lookups against the tamper-evidence ledger) ---------------

export interface LedgerView {
  seq: string;
  document_id: string;
  sha256: string;
  byte_size: string;
  generated_at: Date;
  template_version: string;
  renderer_version: string;
  content_hash: string;
  /** Row hash recomputes and links to the previous row. NULL only if the row vanished mid-query. */
  entry_ok: boolean | null;
}

const LEDGER_SELECT = `SELECT l.seq, l.document_id, l.sha256, l.byte_size, l.generated_at, l.template_version,
       l.renderer_version, l.content_hash, pdf.verify_ledger_entry(l.document_id) AS entry_ok
  FROM pdf.document_ledger l`;

export async function ledgerByContentHash(db: Db, contentHash: string): Promise<LedgerView | null> {
  return (await db.query<LedgerView>(`${LEDGER_SELECT} WHERE l.content_hash = $1`, [contentHash])).rows[0] ?? null;
}

export async function ledgerBySha256(db: Db, sha256: string): Promise<LedgerView | null> {
  return (await db.query<LedgerView>(`${LEDGER_SELECT} WHERE l.sha256 = $1 ORDER BY l.seq LIMIT 1`, [sha256])).rows[0] ?? null;
}

/** Full-chain audit: the first broken seq, or null if the whole chain verifies. O(ledger size). */
export async function auditLedger(db: Db): Promise<{ firstBrokenSeq: number | null; entries: number }> {
  const r = await db.query<{ broken: string | null; n: string }>(
    'SELECT pdf.verify_ledger() AS broken, (SELECT count(*) FROM pdf.document_ledger) AS n',
  );
  const row = r.rows[0];
  return { firstBrokenSeq: row?.broken != null ? Number(row.broken) : null, entries: Number(row?.n ?? 0) };
}
