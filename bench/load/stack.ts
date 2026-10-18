// Starts the real service the way it runs in production: the API and the worker as two
// separate Node processes (plus Chromium children) on one box, talking to Postgres and
// storage. The load generator is a third process, standing in for Django.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { createTestDb } from '../../test/integration/helpers.js';

export const TOKEN = 'load-test-token-load-test';

export interface Stack {
  baseUrl: string;
  dbUrl: string;
  pool: pg.Pool;
  storageDir: string;
  workers: ChildProcess[];
  startWorker(extraEnv?: Record<string, string>): Promise<ChildProcess>;
  stop(): Promise<void>;
}

function spawnNode(entry: string, env: Record<string, string>, tag: string, log: string[]): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const keep = (b: Buffer): void => {
    for (const line of b.toString().split('\n')) if (line.trim()) log.push(`[${tag}] ${line}`);
    if (log.length > 400) log.splice(0, log.length - 400);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  return child;
}

async function waitReady(baseUrl: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`${baseUrl}/readyz`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error('API did not become ready');
    await sleep(150);
  }
}

export async function startStack(opts: { name: string; port?: number; env?: Record<string, string>; withWorker?: boolean }): Promise<Stack & { log: string[] }> {
  const { pool, url: dbUrl } = await createTestDb(opts.name);
  const port = opts.port ?? 3200;
  const storageDir = mkdtempSync(join(tmpdir(), 'pdf-load-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    DATABASE_URL: dbUrl, STORAGE_DIR: storageDir, PUBLIC_BASE_URL: baseUrl,
    URL_SIGNING_SECRET: 'load-signing-secret-1234', SERVICE_TOKEN: TOKEN,
    PORT: String(port), HOST: '127.0.0.1',
    WORKER_CONCURRENCY: '2', POLL_INTERVAL_MS: '1000', LEASE_SECONDS: '60', SWEEP_INTERVAL_MS: '2000',
    ...opts.env,
  };
  const log: string[] = [];
  const children: ChildProcess[] = [];
  const workers: ChildProcess[] = [];

  const api = spawnNode('src/api/main.ts', env, 'api', log);
  children.push(api);
  await waitReady(baseUrl);

  const startWorker = async (extraEnv: Record<string, string> = {}): Promise<ChildProcess> => {
    const w = spawnNode('src/worker/main.ts', { ...env, ...extraEnv }, `worker${workers.length}`, log);
    workers.push(w);
    children.push(w);
    await sleep(500);
    return w;
  };
  if (opts.withWorker !== false) await startWorker();

  const stop = async (): Promise<void> => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    await sleep(2500);
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    await pool.end();
  };
  return { baseUrl, dbUrl, pool, storageDir, workers, startWorker, stop, log };
}

/** Counts processes whose command line contains `needle` (no `ps` in the slim image). */
export async function countProcesses(needle: string): Promise<number> {
  const { readdir, readFile } = await import('node:fs/promises');
  let n = 0;
  for (const pid of (await readdir('/proc')).filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replace(/\0/g, ' ');
      if (cmd.includes(needle)) n++;
    } catch {
      /* exited */
    }
  }
  return n;
}

/**
 * Chromium BROWSER main processes only: helper processes (zygote, gpu, renderer, utility) carry
 * `--type=` and crashpad handlers are separate, so counting 'chrome' overstates by ~10x.
 */
export async function countChromeBrowsers(): Promise<number> {
  const { readdir, readFile } = await import('node:fs/promises');
  let n = 0;
  for (const pid of (await readdir('/proc')).filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replace(/\0/g, ' ');
      if (cmd.includes('chrome') && cmd.includes('--headless') && !cmd.includes('--type=') && !cmd.includes('crashpad')) n++;
    } catch {
      /* exited */
    }
  }
  return n;
}
