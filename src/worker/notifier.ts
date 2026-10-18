import pg from 'pg';
import type { Logger } from '../log.js';

/**
 * Wakes idle workers the moment a job is enqueued (Postgres LISTEN/NOTIFY), so queue pickup
 * adds ~ms instead of up to a poll interval. It is only an optimisation: workers also poll,
 * so a dropped LISTEN connection costs latency, never correctness.
 */
export class JobNotifier {
  private client: pg.Client | null = null;
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly connectionString: string,
    private readonly log: Logger,
  ) {}

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on('notification', () => this.wake());
    client.on('error', (e) => {
      this.log.warn('notifier_connection_lost', { error: e.message });
      this.client = null;
    });
    await client.connect();
    await client.query('LISTEN pdf_jobs');
    this.client = client;
  }

  wake(): void {
    for (const w of [...this.waiters]) w();
  }

  /**
   * Resolves on the next notification, after `timeoutMs`, or when `signal` aborts (already
   * aborted resolves at once), whichever comes first. The signal closes the shutdown race
   * where stop() fires before a worker has started waiting.
   */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async stop(): Promise<void> {
    this.wake();
    const c = this.client;
    this.client = null;
    await c?.end().catch(() => undefined);
  }
}
