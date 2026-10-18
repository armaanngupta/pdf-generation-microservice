// The load generator: stands in for Django. Sends unique documents (no cache hits) and, where
// asked, follows a 202 by polling exactly like the real client library would.
import { setTimeout as sleep } from 'node:timers/promises';
import { invoiceToEnvelope } from '../../src/shared/envelope.js';
import { makeInvoice } from '../../src/shared/fixtures.js';
import { TOKEN } from './stack.js';

export const CUSTOMER = 'load-customer';

export interface Sample {
  /** ok = a download URL was obtained; rejected = HTTP 429; failed = anything else. */
  status: 'ok' | 'rejected' | 'failed' | 'timeout';
  http: number;
  /** true when the first response already carried the download URL (no polling needed). */
  direct: boolean;
  latencyMs: number;
}

const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
  authorization: `Bearer ${TOKEN}`,
  'content-type': 'application/json',
  ...extra,
});

let keySeq = 0;
const key = (): string => `load-${process.pid}-${++keySeq}-${Date.now()}`;

/** A unique 25-row invoice per seed, so every request is a real render. */
export function singleBody(seed: number, rows = 25): string {
  const { document, provenance } = invoiceToEnvelope(makeInvoice(rows, seed), `doc-${seed}`);
  return JSON.stringify({ customerId: CUSTOMER, provenance: { capturedAt: provenance.capturedAt }, document });
}

export function bulkBody(seed0: number, n: number, rows = 25): string {
  const documents = Array.from({ length: n }, (_, i) => invoiceToEnvelope(makeInvoice(rows, seed0 + i), `b${seed0}-${i}`).document);
  return JSON.stringify({ customerId: CUSTOMER, provenance: { capturedAt: '2026-10-12T14:32:07+05:30' }, documents });
}

export class LoadClient {
  constructor(private readonly base: string) {}

  /** Submit one document; follow a 202 by polling every `pollMs` until done. */
  async single(seed: number, opts: { pollMs?: number; giveUpMs?: number; poll?: boolean; waitMs?: number } = {}): Promise<Sample> {
    const t0 = performance.now();
    const pollMs = opts.pollMs ?? 100;
    const giveUp = t0 + (opts.giveUpMs ?? 180_000);
    let res: Response;
    try {
      res = await fetch(`${this.base}/v1/documents:render?wait=${opts.waitMs ?? 3000}`, { method: 'POST', headers: headers({ 'idempotency-key': key() }), body: singleBody(seed) });
    } catch {
      return { status: 'failed', http: 0, direct: false, latencyMs: performance.now() - t0 };
    }
    if (res.status === 200) {
      await res.arrayBuffer();
      return { status: 'ok', http: 200, direct: true, latencyMs: performance.now() - t0 };
    }
    if (res.status === 429) {
      await res.arrayBuffer();
      return { status: 'rejected', http: 429, direct: false, latencyMs: performance.now() - t0 };
    }
    if (res.status !== 202) {
      await res.arrayBuffer();
      return { status: 'failed', http: res.status, direct: false, latencyMs: performance.now() - t0 };
    }
    const { requestId } = (await res.json()) as { requestId: string };
    if (opts.poll === false) return { status: 'ok', http: 202, direct: false, latencyMs: performance.now() - t0 };
    for (;;) {
      await sleep(pollMs);
      const r = await fetch(`${this.base}/v1/jobs/${requestId}`, { headers: headers({ 'x-customer-id': CUSTOMER }) });
      const j = (await r.json()) as { status?: string };
      if (j.status === 'done') return { status: 'ok', http: 202, direct: false, latencyMs: performance.now() - t0 };
      if (j.status === 'failed') return { status: 'failed', http: 202, direct: false, latencyMs: performance.now() - t0 };
      if (performance.now() > giveUp) return { status: 'timeout', http: 202, direct: false, latencyMs: performance.now() - t0 };
    }
  }

  async bulk(seed0: number, n: number): Promise<{ http: number; requestId?: string }> {
    try {
      const res = await fetch(`${this.base}/v1/jobs`, { method: 'POST', headers: headers({ 'idempotency-key': key() }), body: bulkBody(seed0, n) });
      const j = (await res.json()) as { requestId?: string };
      return j.requestId ? { http: res.status, requestId: j.requestId } : { http: res.status };
    } catch {
      return { http: 0 };
    }
  }
}

/** Exponential inter-arrival times: a Poisson process at `perMin` arrivals per minute. */
export function poissonOffsets(perMin: number, seconds: number, rand: () => number = Math.random): number[] {
  const out: number[] = [];
  let t = 0;
  for (;;) {
    t += (-Math.log(1 - rand()) / perMin) * 60_000;
    if (t > seconds * 1000) return out;
    out.push(t);
  }
}
