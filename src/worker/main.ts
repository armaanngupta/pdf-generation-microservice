import pg from 'pg';
import { loadConfig } from '../config.js';
import { jsonLogger } from '../log.js';
import { FakeRenderer } from '../render/fake-renderer.js';
import { PuppeteerRenderer } from '../render/puppeteer-renderer.js';
import type { Renderer } from '../render/renderer.js';
import { LocalStorage } from '../storage/storage.js';
import { JobNotifier } from './notifier.js';
import { Worker } from './worker.js';

const cfg = loadConfig();
const log = jsonLogger({ svc: 'pdf-worker' });
// Small pool: claims, heartbeats and ledger writes. RDS connections are shared with Django.
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: cfg.WORKER_CONCURRENCY * 2 + 2 });
const storage = new LocalStorage(cfg.STORAGE_DIR, cfg.PUBLIC_BASE_URL, cfg.URL_SIGNING_SECRET);

const renderer: Renderer =
  process.env['RENDERER'] === 'fake'
    ? new FakeRenderer()
    : new PuppeteerRenderer({
        concurrency: cfg.WORKER_CONCURRENCY,
        timeoutMs: cfg.RENDER_TIMEOUT_MS,
        recycleAfter: cfg.BROWSER_RECYCLE_AFTER,
        verifyBaseUrl: cfg.VERIFY_BASE_URL ?? cfg.PUBLIC_BASE_URL,
      });

const notifier = new JobNotifier(cfg.DATABASE_URL, log);
await notifier.start().catch((e: unknown) => log.warn('notifier_unavailable_polling_only', { error: String(e) }));

const worker = new Worker({ pool, storage, renderer, cfg, log, notifier });
worker.start();
log.info('worker_started', { concurrency: cfg.WORKER_CONCURRENCY, renderer: process.env['RENDERER'] ?? 'puppeteer' });

const shutdown = async (): Promise<void> => {
  log.info('worker_stopping');
  await worker.stop(); // in-flight renders finish; unfinished leases are re-queued by the sweeper
  await notifier.stop();
  await renderer.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
