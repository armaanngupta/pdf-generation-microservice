// Integration tests for db/migrations/001_init.sql and db/queries/queue.sql against a real
// Postgres. Start a throwaway one first:
//   docker run -d --rm --name pdf-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
//   npm run test:integration
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { loadQueries } from '../../src/db/queries.js';

const url = process.env['PDF_TEST_DATABASE_URL'] ?? 'postgres://postgres:test@localhost:54329/postgres';
const q = loadQueries();
const migration = readFileSync(new URL('../../db/migrations/001_init.sql', import.meta.url), 'utf8');
const sha = (c: string): string => c.repeat(64).slice(0, 64);

let pool: pg.Pool;

async function newRequest(total = 1, kind: 'single' | 'bulk' = 'single'): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO pdf.requests (customer_id, kind, idempotency_key, snapshot_s3_key, captured_at, total_documents)
     VALUES ('c1', $1, gen_random_uuid()::text, 's3://snap', now(), $2) RETURNING id`,
    [kind, total],
  );
  return r.rows[0]!.id;
}

async function addJob(
  requestId: string,
  index: number,
  opts: { lane?: 'interactive' | 'bulk'; exclusive?: boolean; hash?: string } = {},
): Promise<string> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO pdf.jobs (request_id, doc_id, doc_index, lane, content_hash, exclusive)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [requestId, `doc-${index}`, index, opts.lane ?? 'interactive', opts.hash ?? sha(String(index % 10)), opts.exclusive ?? false],
  );
  return r.rows[0]!.id;
}

async function newDocument(n: number): Promise<string> {
  const hex = n.toString(16).padStart(2, '0');
  const r = await pool.query<{ id: string }>(
    `INSERT INTO pdf.documents (content_hash, s3_key, sha256, byte_size, template_version, renderer_version)
     VALUES ($1, 's3://pdf', $2, 1000, 'invoice-gst@1.0.0', 'chrome-132') RETURNING id`,
    [hex.repeat(32), hex.repeat(32)],
  );
  return r.rows[0]!.id;
}

const claim = async (worker: string, lease = 30): Promise<pg.QueryResultRow | undefined> =>
  (await pool.query(q['claim_next']!, [worker, lease])).rows[0];

before(async () => {
  pool = new pg.Pool({ connectionString: url, max: 12 });
  await pool.query('DROP SCHEMA IF EXISTS pdf CASCADE');
  await pool.query(migration);
});
beforeEach(async () => {
  await pool.query('TRUNCATE pdf.requests CASCADE'); // cascades to jobs
  await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
  await pool.query('TRUNCATE pdf.document_ledger, pdf.documents CASCADE');
  await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
});
after(async () => {
  await pool.end();
});

describe('queue: claim', () => {
  it('claims interactive before bulk, then oldest first', async () => {
    const r = await newRequest(3, 'bulk');
    const bulk = await addJob(r, 0, { lane: 'bulk' });
    const i1 = await addJob(r, 1, { lane: 'interactive' });
    const i2 = await addJob(r, 2, { lane: 'interactive' });
    assert.equal((await claim('w1'))?.['id'], i1);
    assert.equal((await claim('w1'))?.['id'], i2);
    assert.equal((await claim('w1'))?.['id'], bulk);
    assert.equal(await claim('w1'), undefined);
  });

  it('marks the job running with a lease and increments attempt', async () => {
    const r = await newRequest();
    await addJob(r, 0);
    const j = await claim('worker-a', 60);
    assert.equal(j?.['status'], 'running');
    assert.equal(j?.['locked_by'], 'worker-a');
    assert.equal(j?.['attempt'], 1);
    assert.ok(new Date(j?.['lease_until']).getTime() > Date.now() + 50_000);
  });

  it('hands every job to exactly one of several concurrent workers (SKIP LOCKED)', async () => {
    const r = await newRequest(100, 'bulk');
    for (let i = 0; i < 100; i++) await addJob(r, i, { lane: 'bulk' });
    const claimed: string[][] = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(async (w) => {
        const mine: string[] = [];
        for (;;) {
          const j = await claim(w);
          if (!j) return mine;
          mine.push(j['id'] as string);
        }
      }),
    );
    const all = claimed.flat();
    assert.equal(all.length, 100);
    assert.equal(new Set(all).size, 100, 'a job was claimed twice');
    assert.ok(claimed.filter((c) => c.length > 0).length > 1, 'expected work to be spread across workers');
  });

  it('a claim is never blocked by a row another worker holds (what SKIP LOCKED actually buys)', async () => {
    // Deterministic, because random contention proved too weak to detect its absence:
    // hold the lock on the head job as a worker mid-claim would, then claim from another
    // connection. With SKIP LOCKED we get the next job at once; without it the claim blocks
    // (and, once unblocked, can return nothing even though jobs remain).
    const r = await newRequest(2, 'bulk');
    const j0 = await addJob(r, 0, { lane: 'bulk' });
    const j1 = await addJob(r, 1, { lane: 'bulk' });
    const holder = await pool.connect();
    let pending: Promise<pg.QueryResultRow | undefined> | undefined;
    try {
      await holder.query('BEGIN');
      const held = await holder.query(
        `SELECT id FROM pdf.jobs WHERE status='queued' ORDER BY priority, run_after, created_at FOR UPDATE LIMIT 1`,
      );
      assert.equal(held.rows[0].id, j0);
      pending = claim('w1');
      const result = await Promise.race([pending, sleep(1500).then(() => 'blocked' as const)]);
      assert.notEqual(result, 'blocked', 'claim blocked on a row locked by another worker');
      assert.equal((result as pg.QueryResultRow | undefined)?.['id'], j1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await pending?.catch(() => undefined);
    }
  });

  it('runs at most one exclusive job at a time and lets others proceed', async () => {
    const r = await newRequest(3, 'bulk');
    const h1 = await addJob(r, 0, { lane: 'bulk', exclusive: true });
    const h2 = await addJob(r, 1, { lane: 'bulk', exclusive: true });
    const n = await addJob(r, 2, { lane: 'bulk' });
    assert.equal((await claim('w1'))?.['id'], h1);
    assert.equal((await claim('w2'))?.['id'], n, 'normal job should bypass the blocked exclusive one');
    assert.equal(await claim('w3'), undefined, 'second exclusive must wait');
    await pool.query(q['complete']!, [h1, 'w1', await newDocument(1)]);
    assert.equal((await claim('w3'))?.['id'], h2);
  });

  it('backstop: the unique index rejects two running exclusive jobs', async () => {
    const r = await newRequest(2, 'bulk');
    const a = await addJob(r, 0, { exclusive: true });
    const b = await addJob(r, 1, { exclusive: true });
    await pool.query(`UPDATE pdf.jobs SET status='running', locked_by='x', lease_until=now()+interval '1 min' WHERE id=$1`, [a]);
    await assert.rejects(
      pool.query(`UPDATE pdf.jobs SET status='running', locked_by='y', lease_until=now()+interval '1 min' WHERE id=$1`, [b]),
      /jobs_one_exclusive_running/,
    );
  });
});

describe('queue: lifecycle', () => {
  it('complete() needs the owning worker and a document', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('w1');
    assert.equal((await pool.query(q['complete']!, [id, 'someone-else', await newDocument(1)])).rowCount, 0);
    assert.equal((await pool.query(q['complete']!, [id, 'w1', await newDocument(2)])).rowCount, 1);
    const row = (await pool.query('SELECT status, locked_by, finished_at FROM pdf.jobs WHERE id=$1', [id])).rows[0];
    assert.equal(row.status, 'done');
    assert.equal(row.locked_by, null);
    assert.ok(row.finished_at);
  });

  it('the database refuses a done job without a document', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('w1');
    await assert.rejects(
      pool.query(`UPDATE pdf.jobs SET status='done', locked_by=NULL, lease_until=NULL WHERE id=$1`, [id]),
      /check constraint/,
    );
  });

  it('fail(): retryable goes back to the queue on the next ladder rung; exhaustion is permanent', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('w1');
    let res = await pool.query(q['fail']!, [id, 'w1', 'oom', 'renderer crashed', true]);
    assert.equal(res.rows[0].status, 'queued');
    assert.equal((await pool.query('SELECT strategy FROM pdf.jobs WHERE id=$1', [id])).rows[0].strategy, 'chunked');
    await pool.query(`UPDATE pdf.jobs SET run_after=now() WHERE id=$1`, [id]);
    await claim('w1');
    res = await pool.query(q['fail']!, [id, 'w1', 'oom', 'again', true]);
    assert.equal(res.rows[0].status, 'queued');
    assert.equal((await pool.query('SELECT strategy FROM pdf.jobs WHERE id=$1', [id])).rows[0].strategy, 'chunked_no_images');
    await pool.query(`UPDATE pdf.jobs SET run_after=now() WHERE id=$1`, [id]);
    await claim('w1');
    res = await pool.query(q['fail']!, [id, 'w1', 'oom', 'third time', true]);
    assert.equal(res.rows[0].status, 'permanent_failed');
    const row = (await pool.query('SELECT error_code, attempt FROM pdf.jobs WHERE id=$1', [id])).rows[0];
    assert.equal(row.error_code, 'oom');
    assert.equal(row.attempt, 3);
  });

  it('fail(): a non-retryable error is permanent immediately', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('w1');
    const res = await pool.query(q['fail']!, [id, 'w1', 'invalid_template', 'bad input', false]);
    assert.equal(res.rows[0].status, 'permanent_failed');
  });

  it('a crashed worker: its lease expires, the sweeper requeues, another worker finishes it', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('dead-worker', 0.2);
    assert.equal(await claim('w2'), undefined, 'a leased job must not be claimable');
    await sleep(400);
    const swept = await pool.query(q['sweep_expired_leases']!);
    assert.deepEqual(swept.rows.map((x) => x.status), ['queued']);
    await pool.query(`UPDATE pdf.jobs SET run_after=now() WHERE id=$1`, [id]); // skip the backoff
    const again = await claim('w2');
    assert.equal(again?.['id'], id);
    assert.equal(again?.['attempt'], 2);
    assert.equal((await pool.query(q['complete']!, [id, 'w2', await newDocument(3)])).rowCount, 1);
  });

  it('a job that keeps losing its worker ends permanent_failed(lease_expired)', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    for (let i = 0; i < 3; i++) {
      await pool.query(`UPDATE pdf.jobs SET run_after=now() WHERE id=$1`, [id]);
      assert.ok(await claim('flaky', 0.1));
      await sleep(250);
      await pool.query(q['sweep_expired_leases']!);
    }
    const row = (await pool.query('SELECT status, error_code FROM pdf.jobs WHERE id=$1', [id])).rows[0];
    assert.equal(row.status, 'permanent_failed');
    assert.equal(row.error_code, 'lease_expired');
  });

  it('heartbeat extends the lease only for the owner', async () => {
    const r = await newRequest();
    const id = await addJob(r, 0);
    await claim('w1', 1);
    assert.equal((await pool.query(q['heartbeat']!, [id, 'w1', 100])).rowCount, 1);
    assert.equal((await pool.query(q['heartbeat']!, [id, 'w2', 100])).rowCount, 0);
  });

  it('request_counts and queue_depth report what admission control needs', async () => {
    const r = await newRequest(4, 'bulk');
    for (let i = 0; i < 3; i++) await addJob(r, i, { lane: 'bulk' });
    await addJob(r, 3, { lane: 'interactive' });
    await claim('w1');
    const counts = (await pool.query(q['request_counts']!, [r])).rows[0];
    assert.deepEqual([counts.queued, counts.running, counts.done], ['3', '1', '0']);
    const depth = Object.fromEntries((await pool.query(q['queue_depth']!)).rows.map((x) => [x.lane, Number(x.depth)]));
    assert.deepEqual(depth, { interactive: 1, bulk: 3 });
  });
});

describe('ledger', () => {
  const append = async (docId: string, n: number): Promise<pg.QueryResultRow> =>
    (
      await pool.query(`SELECT * FROM pdf.append_ledger($1, $2, 1000, now(), 'invoice-gst@1.0.0', 'chrome-132', $3)`, [
        docId,
        n.toString(16).padStart(2, '0').repeat(32),
        n.toString(16).padStart(2, '0').repeat(32),
      ])
    ).rows[0]!;

  it('builds a verifiable chain', async () => {
    const rows = [];
    for (let i = 1; i <= 3; i++) rows.push(await append(await newDocument(i), i));
    assert.deepEqual(rows.map((x) => Number(x.seq)), [1, 2, 3]);
    assert.equal(rows[0]!.prev_row_hash, '0'.repeat(64));
    assert.equal(rows[1]!.prev_row_hash, rows[0]!.row_hash);
    assert.equal((await pool.query('SELECT pdf.verify_ledger() AS v')).rows[0].v, null);
  });

  it('appending the same document twice returns the same row', async () => {
    const d = await newDocument(1);
    const a = await append(d, 1);
    const b = await append(d, 1);
    assert.equal(a.row_hash, b.row_hash);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pdf.document_ledger')).rows[0].n, 1);
  });

  it('concurrent appends cannot fork the chain', async () => {
    const docs = await Promise.all(Array.from({ length: 12 }, (_, i) => newDocument(i + 1)));
    await Promise.all(docs.map((d, i) => append(d, i + 1)));
    const seqs = (await pool.query('SELECT seq FROM pdf.document_ledger ORDER BY seq')).rows.map((x) => Number(x.seq));
    assert.deepEqual(seqs, Array.from({ length: 12 }, (_, i) => i + 1));
    assert.equal((await pool.query('SELECT pdf.verify_ledger() AS v')).rows[0].v, null);
  });

  it('rejects UPDATE and DELETE; and an owner who bypasses the trigger is still caught by verify', async () => {
    for (let i = 1; i <= 3; i++) await append(await newDocument(i), i);
    await assert.rejects(pool.query(`UPDATE pdf.document_ledger SET sha256='${'a'.repeat(64)}' WHERE seq=2`), /append-only/);
    await assert.rejects(pool.query('DELETE FROM pdf.document_ledger WHERE seq=2'), /append-only/);
    // Tamper as the table owner, bypassing the friction trigger:
    await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
    await pool.query(`UPDATE pdf.document_ledger SET sha256='${'a'.repeat(64)}' WHERE seq=2`);
    await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
    assert.equal(Number((await pool.query('SELECT pdf.verify_ledger() AS v')).rows[0].v), 2);
  });

  it('detects a deleted middle row too', async () => {
    for (let i = 1; i <= 3; i++) await append(await newDocument(i), i);
    await pool.query('ALTER TABLE pdf.document_ledger DISABLE TRIGGER ALL');
    await pool.query('DELETE FROM pdf.document_ledger WHERE seq=2');
    await pool.query('ALTER TABLE pdf.document_ledger ENABLE TRIGGER ALL');
    assert.equal(Number((await pool.query('SELECT pdf.verify_ledger() AS v')).rows[0].v), 3);
  });

  it('the service role can append and read, but not write the ledger directly', async () => {
    const d = await newDocument(1);
    const c = await pool.connect();
    try {
      await c.query('SET ROLE pdf_service');
      const ok = await c.query(`SELECT * FROM pdf.append_ledger($1, $2, 10, now(), 't@1.0.0', 'r', $2)`, [d, 'ab'.repeat(32)]);
      assert.equal(ok.rowCount, 1);
      assert.equal((await c.query('SELECT count(*)::int AS n FROM pdf.document_ledger')).rows[0].n, 1);
      await assert.rejects(c.query(`DELETE FROM pdf.document_ledger`), /permission denied/);
      await assert.rejects(
        c.query(`INSERT INTO pdf.document_ledger VALUES (9, $1, $2, 1, now(), 't', 'r', $2, $2, $2)`, [d, 'cd'.repeat(32)]),
        /permission denied/,
      );
    } finally {
      await c.query('RESET ROLE');
      c.release();
    }
  });
});
