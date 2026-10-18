import { createHash } from 'node:crypto';
import yazl from 'yazl';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/**
 * Greedy split into parts of at most `limit` bytes, never splitting an item and never
 * emitting an empty part (one oversize item gets a part of its own). Order is preserved,
 * so part N holds a contiguous run of documents.
 */
export function planParts<T extends { bytes: number }>(items: T[], limit: number): T[][] {
  const parts: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const it of items) {
    if (cur.length > 0 && size + it.bytes > limit) {
      parts.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += it.bytes;
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

/** "001_INV-000025.pdf": index prefix keeps names unique and ordered; the rest is sanitised. */
export function entryName(docIndex: number, docId: string): string {
  const safe = docId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 80) || 'document';
  return `${String(docIndex + 1).padStart(3, '0')}_${safe}.pdf`;
}

/**
 * yazl encodes the entry time from LOCAL date fields, so the same instant would produce
 * different bytes on hosts in different time zones. Build a Date whose local fields are the
 * IST wall-clock of `at`: identical bytes everywhere.
 */
export function dosTime(at: Date): Date {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }).formatToParts(at).map((x) => [x.type, Number(x.value)]),
  ) as Record<string, number>;
  return new Date(p['year']!, p['month']! - 1, p['day']!, p['hour']!, p['minute']!, p['second']!);
}

/**
 * STORE-only ZIP (PDFs are already compressed; deflating them costs CPU for ~nothing on a
 * shared 2-vCPU box). Deterministic: same entries and time give the same bytes, so a retried
 * assembly overwrites its own object with an identical one.
 */
export async function buildZip(entries: ZipEntry[], at: Date): Promise<{ bytes: Buffer; sha256: string }> {
  const zip = new yazl.ZipFile();
  const mtime = dosTime(at);
  for (const e of entries) {
    zip.addBuffer(Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength), e.name, {
      compress: false,
      mtime,
      mode: 0o100644,
    });
  }
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  const bytes = Buffer.concat(chunks);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
