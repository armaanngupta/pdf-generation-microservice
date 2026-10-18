import type pg from 'pg';
import type { Config } from '../config.js';
import {
  type BundleEntry,
  extendBundleLease,
  finishBundle,
  getDocuments,
  getRequest,
} from '../db/repo.js';
import { bytesSha256 } from '../shared/hash.js';
import type { Storage } from '../storage/storage.js';
import { buildZip, entryName, planParts } from './zip.js';

export interface BundleDeps {
  pool: pg.Pool;
  storage: Storage;
  cfg: Config;
}

export const bundleKey = (requestId: string, part: number, total: number): string =>
  `bundles/${requestId}/part-${part}-of-${total}.zip`;

/** A stored PDF no longer matches the hash we recorded for it: never bundle it silently. */
export class IntegrityError extends Error {}

/**
 * Builds the ZIP parts for a settled bulk request and publishes them atomically.
 * Safe to run twice: keys are deterministic and the ZIP bytes are deterministic, so a
 * retry overwrites its own objects with identical ones; the DB flip is a single
 * transaction guarded by the 'building' state.
 *
 * Returns 'skipped' when no document succeeded (nothing to bundle).
 */
export async function assembleBundle(d: BundleDeps, requestId: string): Promise<'ready' | 'skipped' | 'lost'> {
  const { pool, storage, cfg } = d;
  const r = await getRequest(pool, requestId);
  if (!r) throw new Error(`request ${requestId} not found`);

  const doneJobs = r.jobs.filter((j) => j.status === 'done' && j.document_id);
  if (doneJobs.length === 0) return (await finishBundle(pool, requestId, 'skipped', [])) ? 'skipped' : 'lost';

  const docs = await getDocuments(pool, doneJobs.map((j) => j.document_id as string));
  const items = doneJobs.map((j) => {
    const doc = docs.get(j.document_id as string);
    if (!doc) throw new Error(`document ${j.document_id} missing for job ${j.id}`);
    return { job: j, doc, filename: entryName(j.doc_index, j.doc_id), bytes: Number(doc.byte_size) };
  });

  const parts = planParts(items, cfg.BUNDLE_PART_BYTES);
  const built: Parameters<typeof finishBundle>[3] = [];
  for (const [i, part] of parts.entries()) {
    // Long bundles keep their lease alive between parts; a lost lease means someone else owns it.
    if (!(await extendBundleLease(pool, requestId, cfg.BUNDLE_LEASE_SECONDS))) return 'lost';

    const entries = [];
    const manifest: BundleEntry[] = [];
    for (const it of part) {
      const data = await storage.get(it.doc.s3_key);
      if (bytesSha256(data) !== it.doc.sha256) {
        throw new IntegrityError(`document ${it.doc.id} (${it.job.doc_id}) does not match its recorded SHA-256`);
      }
      entries.push({ name: it.filename, data });
      manifest.push({ docIndex: it.job.doc_index, docId: it.job.doc_id, filename: it.filename, bytes: data.length, sha256: it.doc.sha256 });
    }
    const zip = await buildZip(entries, r.request.captured_at);
    const key = bundleKey(requestId, i + 1, parts.length);
    await storage.put(key, zip.bytes);
    built.push({ partNo: i + 1, totalParts: parts.length, s3Key: key, byteSize: zip.bytes.length, sha256: zip.sha256, entries: manifest });
  }
  return (await finishBundle(pool, requestId, 'ready', built)) ? 'ready' : 'lost';
}
