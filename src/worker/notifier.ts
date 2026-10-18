import pg from 'pg';
import type { Logger } from '../log.js';
import { Wakeup } from './wakeup.js';

/**
 * Wakes idle workers the moment a job is enqueued (Postgres LISTEN/NOTIFY), so queue pickup
 * adds ~ms instead of up to a poll interval. It is only an optimisation: workers also poll,
 * so a dropped LISTEN connection costs latency, never correctness.
 */
export class JobNotifier {
  private client: pg.Client | null = null;
  private readonly wakeup = new Wakeup();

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
    this.wakeup.wake();
  }

  /** Resolves on the next notification, after `timeoutMs`, or when `signal` aborts. */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return this.wakeup.wait(timeoutMs, signal);
  }

  async stop(): Promise<void> {
    this.wake();
    const c = this.client;
    this.client = null;
    await c?.end().catch(() => undefined);
  }
}
