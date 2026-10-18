import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../config.js';
import {
  type JobRow,
  type RequestRow,
  customerOwnsDocument,
  estimateEtaSeconds,
  getBundle,
  getDocument,
  getDocuments,
  auditLedger,
  getRequest,
  ledgerByContentHash,
  ledgerBySha256,
  type LedgerView,
  queueDepth,
  recentCounts,
} from '../db/repo.js';
import { BulkRenderRequest, IdempotencyKey, SingleRenderRequest } from '../shared/schemas.js';
import { VERIFY_CSP, verifyPage } from '../verify/page.js';
import { summarizeRequest } from '../shared/state.js';
import { type LocalStorage, type Storage, assertSafeKey } from '../storage/storage.js';
import { type SubmitOutcome, submit } from '../service/submit.js';

export interface AppDeps {
  pool: pg.Pool;
  storage: Storage;
  cfg: Config;
  /** Present only with local storage: serves /v1/files/* (S3 serves downloads in production). */
  localStorage?: LocalStorage;
  logger?: boolean;
}

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const Uuid = z.string().uuid();

export function buildApp(deps: AppDeps): FastifyInstance {
  const { pool, storage, cfg } = deps;
  // A 100-document bulk body is ~2-5 MB (04 C1).
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 16 * 1024 * 1024 });
  const tokenDigest = sha(cfg.SERVICE_TOKEN);

  // ---- auth: the monolith owns identity; we trust a shared service token --------------
  // /v1/verify is public by design: whoever scans a QR code on a printed document has no token.
  const PUBLIC = [/^\/healthz$/, /^\/readyz$/, /^\/metrics$/, /^\/v1\/files\//, /^\/v1\/verify(\/|\?|$)/];
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (PUBLIC.some((re) => re.test(path))) return;
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!m?.[1] || !timingSafeEqual(sha(m[1]), tokenDigest)) {
      return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'unauthorized' });
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    return reply.code(status).send({ error: status >= 500 ? 'internal' : 'bad_request', message: status >= 500 ? undefined : err.message });
  });

  // ---- helpers ------------------------------------------------------------------------
  const customerOf = (req: FastifyRequest): string | null => {
    const h = req.headers['x-customer-id'];
    return typeof h === 'string' && h.length > 0 && h.length <= 64 ? h : null;
  };

  const sendOutcome = (reply: FastifyReply, o: Exclude<SubmitOutcome, { kind: 'accepted' }>): FastifyReply => {
    switch (o.kind) {
      case 'rejected':
        return reply.code(422).send({ error: o.code, message: o.message, docId: o.docId });
      case 'busy':
        return reply
          .code(429)
          .header('Retry-After', String(o.retryAfterSeconds))
          .send({ status: 'busy', retryAfterSeconds: o.retryAfterSeconds, scope: o.scope });
      case 'conflict':
        return reply.code(409).send({
          error: 'idempotency_key_reuse',
          message: 'this Idempotency-Key was already used with a different request body',
        });
    }
  };

  const idempotencyKey = (req: FastifyRequest): string | null => {
    const p = IdempotencyKey.safeParse(req.headers['idempotency-key']);
    return p.success ? p.data : null;
  };

  async function waitUntilSettled(requestId: string, maxMs: number): Promise<{ request: RequestRow; jobs: JobRow[] }> {
    const deadline = Date.now() + maxMs;
    for (;;) {
      const r = await getRequest(pool, requestId);
      if (!r) throw new Error('request vanished');
      const settled = r.jobs.every((j) => j.status === 'done' || j.status === 'permanent_failed');
      if (settled || Date.now() >= deadline) return r;
      await sleep(100); // each waiting request costs 2 queries per tick; bounded by DEPTH_SYNC_MAX
    }
  }

  /** pending -> building -> ready, or unavailable (every document failed) / failed. */
  async function bundleView(requestId: string): Promise<Record<string, unknown>> {
    const b = await getBundle(pool, requestId);
    const state = b.state === 'none' ? 'pending' : b.state === 'skipped' ? 'unavailable' : b.state;
    return {
      state,
      error: b.state === 'failed' ? b.error : null,
      parts: await Promise.all(
        b.parts.map(async (p) => ({
          part: p.part_no,
          total: p.total_parts,
          bytes: Number(p.byte_size),
          sha256: p.sha256,
          documents: p.entries.length,
          downloadUrl: await storage.presignGet(p.s3_key, cfg.PRESIGN_TTL_SECONDS),
        })),
      ),
    };
  }

  async function requestView(r: { request: RequestRow; jobs: JobRow[] }): Promise<Record<string, unknown>> {
    const counts = { queued: 0, running: 0, done: 0, permanentFailed: 0 };
    for (const j of r.jobs) {
      if (j.status === 'permanent_failed') counts.permanentFailed++;
      else counts[j.status]++;
    }
    const status = summarizeRequest(counts);
    const docs = await getDocuments(pool, r.jobs.flatMap((j) => (j.document_id ? [j.document_id] : [])));
    const jobs = await Promise.all(
      r.jobs.map(async (j) => {
        const doc = j.document_id ? docs.get(j.document_id) : undefined;
        return {
          docId: j.doc_id,
          status: j.status,
          documentId: j.document_id,
          // Lets a client build the verification URL (/v1/verify/<contentHash>) for a document.
          contentHash: j.content_hash,
          downloadUrl: doc ? await storage.presignGet(doc.s3_key, cfg.PRESIGN_TTL_SECONDS) : null,
          errorCode: j.error_code,
        };
      }),
    );
    const active = counts.queued + counts.running > 0;
    const lane = r.request.kind === 'single' ? 'interactive' : 'bulk';
    return {
      requestId: r.request.id,
      status,
      total: r.request.total_documents,
      counts,
      etaSeconds: active ? await estimateEtaSeconds(pool, lane, cfg.WORKER_CONCURRENCY) : 0,
      capturedAt: r.request.captured_at.toISOString(),
      jobs,
      ...(r.request.kind === 'bulk' ? { bundle: await bundleView(r.request.id) } : {}),
    };
  }

  // ---- single document ----------------------------------------------------------------
  app.post('/v1/documents::render', async (req, reply) => {
    const key = idempotencyKey(req);
    if (!key) return reply.code(400).send({ error: 'missing_idempotency_key', message: 'Idempotency-Key header (8-128 chars) is required' });
    const body = SingleRenderRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', issues: body.error.issues });

    const o = await submit({ pool, storage, cfg }, {
      kind: 'single',
      customerId: body.data.customerId,
      idempotencyKey: key,
      provenance: body.data.provenance,
      documents: [body.data.document],
    });
    if (o.kind !== 'accepted') return sendOutcome(reply, o);

    const q = z.coerce.number().int().min(0).safeParse((req.query as { wait?: string }).wait ?? cfg.WAIT_MAX_MS);
    // Holding the connection only makes sense while a render can finish in the window. With a
    // deep queue it cannot, and a wait just burns a connection plus a DB poll loop per request
    // (found by the burst load test: p50 3.6 s to ANSWER, CPU pinned). 09 §D.3: >= 50 -> 202 now.
    const waitMs = o.queueDepth >= cfg.DEPTH_SYNC_MAX ? 0 : Math.min(q.success ? q.data : cfg.WAIT_MAX_MS, cfg.WAIT_MAX_MS);
    const r = await waitUntilSettled(o.requestId, waitMs);
    const job = r.jobs[0];
    if (job?.status === 'done' && job.document_id) {
      const doc = await getDocument(pool, job.document_id);
      if (doc) {
        return reply.code(200).send({
          status: 'ready',
          documentId: doc.id,
          contentHash: doc.content_hash,
          downloadUrl: await storage.presignGet(doc.s3_key, cfg.PRESIGN_TTL_SECONDS),
        });
      }
    }
    if (job?.status === 'permanent_failed') {
      return reply.code(422).send({ error: job.error_code ?? 'render_failed', message: job.error_message ?? 'render failed' });
    }
    const eta = o.etaSeconds ?? (await estimateEtaSeconds(pool, 'interactive', cfg.WORKER_CONCURRENCY));
    return reply.code(202).send({ status: 'accepted', requestId: o.requestId, etaSeconds: eta });
  });

  // ---- bulk ---------------------------------------------------------------------------
  app.post('/v1/jobs', async (req, reply) => {
    const key = idempotencyKey(req);
    if (!key) return reply.code(400).send({ error: 'missing_idempotency_key', message: 'Idempotency-Key header (8-128 chars) is required' });
    const body = BulkRenderRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', issues: body.error.issues });
    const o = await submit({ pool, storage, cfg }, {
      kind: 'bulk',
      customerId: body.data.customerId,
      idempotencyKey: key,
      provenance: body.data.provenance,
      documents: body.data.documents,
    });
    if (o.kind !== 'accepted') return sendOutcome(reply, o);
    return reply.code(202).send({ status: 'accepted', requestId: o.requestId, replayed: o.replayed, etaSeconds: o.etaSeconds });
  });

  // ---- status -------------------------------------------------------------------------
  app.get('/v1/jobs/:id', async (req, reply) => {
    const customer = customerOf(req);
    const id = Uuid.safeParse((req.params as { id: string }).id);
    if (!customer) return reply.code(400).send({ error: 'missing_customer', message: 'X-Customer-Id header is required' });
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const r = await getRequest(pool, id.data);
    // 404, not 403, for another customer's request: do not confirm that it exists.
    if (!r || r.request.customer_id !== customer) return reply.code(404).send({ error: 'not_found' });
    return reply.send(await requestView(r));
  });

  // ---- manifest: what exists, what failed, what to resume (04 C3 layer 5) --------------
  app.get('/v1/jobs/:id/manifest', async (req, reply) => {
    const customer = customerOf(req);
    const id = Uuid.safeParse((req.params as { id: string }).id);
    if (!customer) return reply.code(400).send({ error: 'missing_customer', message: 'X-Customer-Id header is required' });
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const r = await getRequest(pool, id.data);
    if (!r || r.request.customer_id !== customer) return reply.code(404).send({ error: 'not_found' });
    const docs = await getDocuments(pool, r.jobs.flatMap((j) => (j.document_id ? [j.document_id] : [])));
    const b = await getBundle(pool, r.request.id);
    const placement = new Map<number, { part: number; filename: string }>();
    for (const p of b.parts) for (const e of p.entries) placement.set(e.docIndex, { part: p.part_no, filename: e.filename });
    const documents = await Promise.all(
      r.jobs.map(async (j) => {
        const doc = j.document_id ? docs.get(j.document_id) : undefined;
        const at = placement.get(j.doc_index);
        return {
          docIndex: j.doc_index,
          docId: j.doc_id,
          status: j.status,
          contentHash: j.content_hash,
          errorCode: j.error_code,
          filename: at?.filename ?? null,
          part: at?.part ?? null,
          bytes: doc ? Number(doc.byte_size) : null,
          sha256: doc?.sha256 ?? null,
          downloadUrl: doc ? await storage.presignGet(doc.s3_key, cfg.PRESIGN_TTL_SECONDS) : null,
        };
      }),
    );
    return reply.send({
      requestId: r.request.id,
      capturedAt: r.request.captured_at.toISOString(),
      total: r.request.total_documents,
      bundle: await bundleView(r.request.id),
      documents,
    });
  });

  // ---- download (redirect to a time-limited URL; bytes never pass through this process) --
  app.get('/v1/documents/:id/download', async (req, reply) => {
    const customer = customerOf(req);
    const id = Uuid.safeParse((req.params as { id: string }).id);
    if (!customer) return reply.code(400).send({ error: 'missing_customer', message: 'X-Customer-Id header is required' });
    if (!id.success || !(await customerOwnsDocument(pool, customer, id.data))) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const doc = await getDocument(pool, id.data);
    if (!doc) return reply.code(404).send({ error: 'not_found' });
    return reply.redirect(await storage.presignGet(doc.s3_key, cfg.PRESIGN_TTL_SECONDS), 302);
  });

  // ---- local signed file serving with Range support (dev/test stand-in for S3) ---------
  // A browser page on another origin (the ERP) downloads these signed URLs directly so it can show
  // progress and resume with Range. The URL itself is the capability, so '*' is acceptable; set
  // FILES_CORS_ORIGIN to the ERP's origin to tighten it. Range forces a preflight.
  const filesCors = (reply: FastifyReply): FastifyReply =>
    reply
      .header('Access-Control-Allow-Origin', cfg.FILES_CORS_ORIGIN)
      .header('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type')
      .header('Vary', 'Origin');
  app.options('/v1/files/*', async (_req, reply) =>
    filesCors(reply)
      .header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
      .header('Access-Control-Allow-Headers', 'Range')
      .header('Access-Control-Max-Age', '600')
      .code(204)
      .send(),
  );
  app.get('/v1/files/*', async (req, reply) => {
    filesCors(reply);
    const local = deps.localStorage;
    if (!local) return reply.code(404).send({ error: 'not_found' });
    const key = (req.params as { '*': string })['*'];
    try {
      assertSafeKey(key);
    } catch {
      return reply.code(404).send({ error: 'not_found' });
    }
    const { exp, sig } = req.query as { exp?: string; sig?: string };
    if (!local.verify(key, Number(exp), sig ?? '')) return reply.code(403).send({ error: 'invalid_or_expired_url' });

    const file = local.resolveForRead(key);
    const size = await stat(file).then((s) => s.size, () => -1);
    if (size < 0) return reply.code(404).send({ error: 'not_found' });

    reply.header('Accept-Ranges', 'bytes').header('Content-Type', key.endsWith('.pdf') ? 'application/pdf' : key.endsWith('.zip') ? 'application/zip' : 'application/octet-stream');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m) {
      let start: number;
      let end: number;
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, size - Number(m[2])); // suffix range: the last N bytes
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      }
      if (!(start <= end) || start >= size) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${size}`)
        .header('Content-Length', end - start + 1)
        .send(createReadStream(file, { start, end }));
    }
    return reply.header('Content-Length', size).send(createReadStream(file));
  });

  // ---- public verification (04 C5) ------------------------------------------------------
  // Reachable without a token on purpose: a person scanning the QR on a printed invoice has
  // none. Answers carry no customer data, only what the ledger records about the file.
  const ContentHash = z.string().regex(/^[0-9a-f]{64}$/);
  const MAX_VERIFY_BYTES = 32 * 1024 * 1024;
  app.addContentTypeParser(['application/pdf', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: MAX_VERIFY_BYTES }, (_req, body, done) =>
    done(null, body),
  );

  const ledgerFacts = (row: LedgerView): Record<string, unknown> => ({
    issuedAt: row.generated_at.toISOString(),
    templateVersion: row.template_version,
    rendererVersion: row.renderer_version,
    sha256: row.sha256,
    sizeBytes: Number(row.byte_size),
    ledgerSeq: Number(row.seq),
  });

  app.get('/v1/verify/:contentHash', async (req, reply) => {
    const wantsHtml = (req.headers.accept ?? '').includes('text/html');
    const h = ContentHash.safeParse((req.params as { contentHash: string }).contentHash);
    const row = h.success ? await ledgerByContentHash(pool, h.data) : null;
    if (!row) {
      return wantsHtml
        ? reply.code(404).type('text/html; charset=utf-8').header('Content-Security-Policy', VERIFY_CSP).send(verifyPage('unknown', {}))
        : reply.code(404).send({ verdict: 'unknown' });
    }
    const verdict = row.entry_ok === true ? 'issued' : 'record_integrity_failure';
    const facts = ledgerFacts(row);
    return wantsHtml
      ? reply.type('text/html; charset=utf-8').header('Content-Security-Policy', VERIFY_CSP).send(verifyPage(verdict, facts))
      : reply.send({ verdict, ...facts });
  });

  app.post('/v1/verify', async (req, reply) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return reply.code(400).send({ error: 'empty_body', message: 'send the PDF as the request body with Content-Type: application/pdf' });
    }
    const expectedRaw = (req.query as { expected?: string }).expected;
    const expected = expectedRaw === undefined ? undefined : ContentHash.safeParse(expectedRaw);
    if (expected && !expected.success) {
      return reply.code(400).send({ error: 'invalid_expected', message: 'expected must be the 64-hex content hash from the QR code' });
    }
    const sha256 = createHash('sha256').update(body).digest('hex');

    if (expected?.success) {
      // The file claims to be the document behind this QR code: compare to what we issued.
      const row = await ledgerByContentHash(pool, expected.data);
      if (!row) return reply.send({ verdict: 'unknown_document', sha256 });
      if (row.entry_ok !== true) return reply.send({ verdict: 'record_integrity_failure', sha256, ...ledgerFacts(row) });
      return reply.send(
        row.sha256 === sha256
          ? { verdict: 'authentic', sha256, ...ledgerFacts(row) }
          : { verdict: 'modified', sha256, issuedSha256: row.sha256, message: 'this file differs from the document that was issued for this QR code' },
      );
    }
    const row = await ledgerBySha256(pool, sha256);
    if (!row) return reply.send({ verdict: 'not_recognised', sha256, message: 'no document with exactly this content was issued by this service' });
    if (row.entry_ok !== true) return reply.send({ verdict: 'record_integrity_failure', sha256, ...ledgerFacts(row) });
    return reply.send({ verdict: 'authentic', sha256, ...ledgerFacts(row) });
  });

  // Authenticated audit of the WHOLE hash chain (O(ledger)); run it on a schedule, not per request.
  app.get('/v1/ledger/verify', async () => {
    const a = await auditLedger(pool);
    return { intact: a.firstBrokenSeq === null, firstBrokenSeq: a.firstBrokenSeq, entries: a.entries };
  });

  // ---- ops ----------------------------------------------------------------------------
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'database_unavailable' });
    }
  });
  app.get('/metrics', async (_req, reply) => {
    const [depth, recent] = await Promise.all([queueDepth(pool), recentCounts(pool)]);
    const text = [
      '# TYPE pdf_queue_depth gauge',
      `pdf_queue_depth{lane="interactive"} ${depth.interactive}`,
      `pdf_queue_depth{lane="bulk"} ${depth.bulk}`,
      '# TYPE pdf_jobs_rendered_1h gauge',
      `pdf_jobs_rendered_1h ${recent.rendered1h}`,
      '# TYPE pdf_jobs_failed_1h gauge',
      `pdf_jobs_failed_1h ${recent.failed1h}`,
      '',
    ].join('\n');
    return reply.header('Content-Type', 'text/plain; version=0.0.4').send(text);
  });

  return app;
}
