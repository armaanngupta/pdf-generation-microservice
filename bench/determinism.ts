// Are Chromium-produced PDFs byte-reproducible? Gates the canary and the ledger's
// "regenerate and compare" claims (09 D.5). Renders the same input several times,
// in the same browser and in fresh browsers, and compares SHA-256.
import { createHash } from 'node:crypto';
import { makeInvoice } from '../src/shared/fixtures.js';
import { launchBrowser, renderOnce } from './lib.js';

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const invoice = makeInvoice(25);

const hashes: { how: string; hash: string; bytes: Uint8Array }[] = [];

const warm = await launchBrowser({ disableDevShm: false });
for (let i = 0; i < 3; i++) {
  const r = await renderOnce(warm, invoice, 60_000);
  if (r.bytes) hashes.push({ how: `same browser #${i + 1}`, hash: sha(r.bytes), bytes: r.bytes });
  await new Promise((res) => setTimeout(res, 1100)); // cross a clock-second boundary
}
await warm.close();
for (let i = 0; i < 2; i++) {
  const b = await launchBrowser({ disableDevShm: false });
  const r = await renderOnce(b, invoice, 60_000);
  if (r.bytes) hashes.push({ how: `fresh browser #${i + 1}`, hash: sha(r.bytes), bytes: r.bytes });
  await b.close();
}

for (const h of hashes) console.log(h.hash.slice(0, 16), h.how, `${h.bytes.length} bytes`);
const identical = new Set(hashes.map((h) => h.hash)).size === 1;
console.log(`\nbyte-identical across all renders: ${identical}`);

const first = hashes[0];
const second = hashes[1];
if (first && second && !identical) {
  const a = latin1(first.bytes);
  const b = latin1(second.bytes);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  console.log(`first differing offset: ${i}`);
  console.log('A:', JSON.stringify(a.slice(Math.max(0, i - 40), i + 60)));
  console.log('B:', JSON.stringify(b.slice(Math.max(0, i - 40), i + 60)));
  for (const key of ['/CreationDate', '/ModDate', '/Producer', '/Creator', '/ID']) {
    const m = new RegExp(`${key}\\s*[\\[(<][^\\])>]*[\\])>]?`).exec(a);
    console.log(`${key}:`, m ? m[0].slice(0, 90) : 'not found');
  }
  // Normalise the volatile fields, keep length, and see whether the remainder matches.
  const norm = (s: string): string =>
    s
      .replace(/\/(CreationDate|ModDate)\s*\(D:[^)]*\)/g, (m) => m.replace(/\d/g, '0'))
      .replace(/\/ID\s*\[\s*<[0-9a-fA-F]+>\s*<[0-9a-fA-F]+>\s*\]/g, (m) => m.replace(/[0-9a-fA-F]/g, '0'));
  console.log(`identical after normalising dates and /ID (first two): ${norm(a) === norm(b)}`);
}

// Stronger check: how many DISTINCT outputs are there across ALL renders, raw vs normalised?
const normAll = (b: Uint8Array): string =>
  createHash('sha256')
    .update(
      latin1(b)
        .replace(/\/(CreationDate|ModDate)\s*\(D:[^)]*\)/g, (m) => m.replace(/\d/g, '0')),
      'latin1',
    )
    .digest('hex');
console.log(`distinct raw hashes: ${new Set(hashes.map((h) => h.hash)).size} of ${hashes.length}`);
console.log(`distinct hashes after zeroing CreationDate/ModDate: ${new Set(hashes.map((h) => normAll(h.bytes))).size} of ${hashes.length}`);
