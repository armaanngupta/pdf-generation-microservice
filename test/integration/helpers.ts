import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';

const BASE = process.env['PDF_TEST_DATABASE_URL'] ?? 'postgres://postgres:test@localhost:54329/postgres';

/**
 * A fresh, fully migrated database per test file. node --test runs files in parallel
 * processes, so sharing one schema would have them drop each other's tables.
 */
export async function createTestDb(name: string): Promise<{ pool: pg.Pool; url: string }> {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error('bad test db name');
  const db = `pdf_test_${name}`;
  const admin = new pg.Client({ connectionString: BASE });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  const u = new URL(BASE);
  u.pathname = `/${db}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 12 });
  await migrate(pool);
  return { pool, url: u.toString() };
}
