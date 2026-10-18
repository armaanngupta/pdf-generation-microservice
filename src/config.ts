import { z } from 'zod';

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  /** Local dev/test storage root. Production uses S3 behind the same Storage interface. */
  STORAGE_DIR: z.string().default('./.data/storage'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  /**
   * Host printed in every document's QR code and footer. Documents are kept ~8 years, so this
   * host must keep resolving that long; it defaults to PUBLIC_BASE_URL but production should
   * set a stable, dedicated name.
   */
  VERIFY_BASE_URL: z.string().url().optional(),
  /** CORS origin for signed file downloads (the ERP's origin, or '*': the URL is the capability). */
  FILES_CORS_ORIGIN: z.string().default('*'),
  URL_SIGNING_SECRET: z.string().min(16),
  /** Shared secret with the Django client library (the monolith owns identity). */
  SERVICE_TOKEN: z.string().min(16),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  // Worker
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(2),
  LEASE_SECONDS: z.coerce.number().int().min(5).default(60),
  RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  BROWSER_RECYCLE_AFTER: z.coerce.number().int().min(1).default(200),
  POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(500).default(5000),

  // Document limits, from Phase 1 (09 §D.4): >=1000 rows run one at a time; >3000 is refused.
  EXCLUSIVE_ROWS: z.coerce.number().int().min(1).default(1000),
  MAX_ROWS: z.coerce.number().int().min(1).default(3000),

  // Admission control (09 §D.3). Placeholders until Phase 5 measures the real service rate.
  WAIT_MAX_MS: z.coerce.number().int().min(0).default(3500),
  /** At or above this many active jobs a render cannot finish inside the wait window: answer 202 at once. */
  DEPTH_SYNC_MAX: z.coerce.number().int().default(50),
  DEPTH_BULK_REJECT: z.coerce.number().int().default(500),
  DEPTH_HARD_CAP: z.coerce.number().int().default(5000),
  PER_CUSTOMER_MAX_ACTIVE: z.coerce.number().int().default(2000),
  REQUEST_DEADLINE_SECONDS: z.coerce.number().int().default(3600),
  PRESIGN_TTL_SECONDS: z.coerce.number().int().default(900),

  // Bulk ZIP bundles (04 C3): parts of at most ~25 MB so a dropped connection costs one part.
  BUNDLE_PART_BYTES: z.coerce.number().int().min(1024).default(25 * 1024 * 1024),
  BUNDLE_LEASE_SECONDS: z.coerce.number().int().min(5).default(120),
  BUNDLE_RETRY_SECONDS: z.coerce.number().min(0).default(5),
  BUNDLE_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${msg}`);
  }
  return parsed.data;
}
