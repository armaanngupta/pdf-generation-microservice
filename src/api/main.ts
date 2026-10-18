import pg from 'pg';
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrate.js';
import { LocalStorage } from '../storage/storage.js';
import { buildApp } from './app.js';

const cfg = loadConfig();
const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 10 });
await migrate(pool);

// Production swaps LocalStorage for an S3 implementation of the same interface.
const storage = new LocalStorage(cfg.STORAGE_DIR, cfg.PUBLIC_BASE_URL, cfg.URL_SIGNING_SECRET);
const app = buildApp({ pool, storage, localStorage: storage, cfg, logger: true });

// Bound to loopback by default: nginx on the same host routes /api/pdf/* here.
await app.listen({ port: cfg.PORT, host: process.env['HOST'] ?? '127.0.0.1' });

const shutdown = async (): Promise<void> => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
