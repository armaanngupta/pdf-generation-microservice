import { readFileSync, readdirSync } from 'node:fs';
import type pg from 'pg';

const DIR = new URL('../../db/migrations/', import.meta.url);

/** Applies db/migrations/*.sql in filename order, once each, each in its own transaction. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const c = await pool.connect();
  const applied: string[] = [];
  try {
    await c.query('CREATE SCHEMA IF NOT EXISTS pdf');
    await c.query(
      'CREATE TABLE IF NOT EXISTS pdf.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    // One migrator at a time (two API/worker processes starting together).
    await c.query("SELECT pg_advisory_lock(hashtext('pdf.schema_migrations'))");
    try {
      const done = new Set(
        (await c.query<{ version: string }>('SELECT version FROM pdf.schema_migrations')).rows.map((r) => r.version),
      );
      const files = readdirSync(DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
      for (const f of files) {
        if (done.has(f)) continue;
        await c.query('BEGIN');
        try {
          await c.query(readFileSync(new URL(f, DIR), 'utf8'));
          await c.query('INSERT INTO pdf.schema_migrations (version) VALUES ($1)', [f]);
          await c.query('COMMIT');
          applied.push(f);
        } catch (e) {
          await c.query('ROLLBACK');
          throw new Error(`migration ${f} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      await c.query("SELECT pg_advisory_unlock(hashtext('pdf.schema_migrations'))");
    }
  } finally {
    c.release();
  }
  return applied;
}
