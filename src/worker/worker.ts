import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Config } from '../config.js';
import {
  type JobRow,
  appendLedger,
  claimNext,
  completeJob,
  failJob,
  heartbeat,
  requestCapturedAt,
  sweepExpiredLeases,
  upsertDocument,
} from '../db/repo.js';
import type { Logger } from '../log.js';
import { PermanentRenderError, type Renderer } from '../render/renderer.js';
import { pinPdfDates } from '../render/pdfdates.js';
import { bytesSha256, contentHash } from '../shared/hash.js';
import { type Storage, documentKey, snapshotKey } from '../storage/storage.js';
import type { JobNotifier } from './notifier.js';

export interface WorkerDeps {
  pool: pg.Pool;
  storage: Storage;
  renderer: Renderer;
  cfg: Config;
  log: Logger;
  notifier?: JobNotifier;
}

export type JobOutcome = 'done' | 'retry' | 'failed' | 'lost';

interface Snapshot {
  documentType: string;
  templateVersion: string;
  data: Record<string, unknown>;
}

function parseSnapshot(bytes: Uint8Array): Snapshot {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new PermanentRenderError('snapshot_corrupt', 'snapshot is not valid JSON');
  }
  const o = v as Partial<Snapshot> | null;
  if (!o || typeof o.documentType !== 'string' || typeof o.templateVersion !== 'string' || typeof o.data !== 'object' || o.data === null) {
    throw new PermanentRenderError('snapshot_corrupt', 'snapshot has an unexpected shape');
  }
  return { documentType: o.documentType, templateVersion: o.templateVersion, data: o.data };
}

export class Worker {
  private stopping = false;
  private readonly stopSignal = new AbortController();
  private loops: Promise<void>[] = [];
  private sweeper: NodeJS.Timeout | null = null;
  readonly counters = { done: 0, retry: 0, failed: 0, lost: 0 };

  constructor(private readonly d: WorkerDeps) {}

  start(): void {
    const host = `${hostname()}-${process.pid}`;
    for (let i = 0; i < this.d.cfg.WORKER_CONCURRENCY; i++) {
      this.loops.push(this.loop(`${host}-${i}`));
    }
    this.sweeper = setInterval(() => {
      sweepExpiredLeases(this.d.pool).then(
        (rows) => rows.length > 0 && this.d.log.warn('leases_expired', { jobs: rows }),
        (e: unknown) => this.d.log.error('sweep_failed', { error: String(e) }),
      );
    }, this.d.cfg.SWEEP_INTERVAL_MS);
  }

  /** Lets in-flight renders finish, then returns. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopSignal.abort(); // wakes idle loops even if they have not started waiting yet
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.all(this.loops);
  }

  private async loop(workerId: string): Promise<void> {
    const { pool, cfg, log, notifier } = this.d;
    while (!this.stopping) {
      let job: JobRow | null = null;
      try {
        job = await claimNext(pool, workerId, cfg.LEASE_SECONDS);
      } catch (e) {
        log.error('claim_failed', { workerId, error: String(e) });
        await sleep(1000);
        continue;
      }
      if (!job) {
        if (notifier) await notifier.wait(cfg.POLL_INTERVAL_MS, this.stopSignal.signal);
        else await sleep(cfg.POLL_INTERVAL_MS, undefined, { signal: this.stopSignal.signal }).catch(() => undefined);
        continue;
      }
      await this.processOne(job, workerId).catch((e: unknown) =>
        log.error('process_crashed', { jobId: job?.id, error: String(e) }),
      );
    }
  }

  /** Exported for tests. Never throws for a job-level failure: it is recorded on the job. */
  async processOne(job: JobRow, workerId: string): Promise<JobOutcome> {
    const { pool, storage, renderer, cfg, log } = this.d;
    const t0 = Date.now();
    let leaseLost = false;
    const hb = setInterval(() => {
      heartbeat(pool, job.id, workerId, cfg.LEASE_SECONDS).then(
        (ok) => {
          if (!ok) leaseLost = true;
        },
        (e: unknown) => log.warn('heartbeat_failed', { jobId: job.id, error: String(e) }),
      );
    }, (cfg.LEASE_SECONDS * 1000) / 3);

    try {
      const [capturedAt, snapBytes] = await Promise.all([
        requestCapturedAt(pool, job.request_id),
        storage.get(snapshotKey(job.content_hash)).catch((e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') throw new PermanentRenderError('snapshot_missing', 'snapshot object not found');
          throw e;
        }),
      ]);
      const snap = parseSnapshot(snapBytes);
      // Integrity: the object we were asked to render must be the one that was hashed.
      if (contentHash(snap) !== job.content_hash) {
        throw new PermanentRenderError('snapshot_corrupt', 'snapshot does not match its content hash');
      }

      const out = await this.d.renderer.render({ ...snap, capturedAt, strategy: job.strategy });
      const { pdf } = pinPdfDates(out.pdf, capturedAt);
      const sha256 = bytesSha256(pdf);
      const s3Key = documentKey(job.content_hash, sha256);
      await storage.put(s3Key, pdf);

      const doc = await upsertDocument(pool, {
        contentHash: job.content_hash,
        s3Key,
        sha256,
        byteSize: pdf.length,
        templateVersion: snap.templateVersion,
        rendererVersion: out.rendererVersion,
      });
      await appendLedger(pool, doc, new Date());
      const ok = await completeJob(pool, job.id, workerId, doc.id);
      // `false` = someone else holds the job now (our lease expired). The document is
      // content-addressed, so the duplicate work is harmless; just don't claim credit.
      const outcome: JobOutcome = ok ? 'done' : 'lost';
      this.counters[outcome]++;
      log.info('job_done', { jobId: job.id, outcome, ms: Date.now() - t0, bytes: pdf.length, attempt: job.attempt, leaseLost });
      return outcome;
    } catch (e) {
      const permanent = e instanceof PermanentRenderError;
      const rawCode = (e as { code?: unknown }).code;
      const code = typeof rawCode === 'string' ? rawCode : 'render_failed';
      const message = e instanceof Error ? e.message : String(e);
      const status = await failJob(pool, job.id, workerId, code, message, !permanent);
      const outcome: JobOutcome = status === 'queued' ? 'retry' : status === 'lost' ? 'lost' : 'failed';
      this.counters[outcome]++;
      log.warn('job_failed', { jobId: job.id, code, message, outcome, attempt: job.attempt, ms: Date.now() - t0 });
      return outcome;
    } finally {
      clearInterval(hb);
    }
  }
}
