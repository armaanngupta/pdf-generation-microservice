import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { readZip } from '../../test/zip-reader.js';
import { buildZip, dosTime, entryName, planParts } from './zip.js';

const item = (bytes: number, id = bytes): { bytes: number; id: number } => ({ bytes, id });

describe('planParts', () => {
  it('splits greedily, preserving order, never splitting an item', () => {
    const parts = planParts([item(10, 1), item(10, 2), item(10, 3), item(10, 4), item(10, 5)], 25);
    assert.deepEqual(parts.map((p) => p.map((x) => x.id)), [[1, 2], [3, 4], [5]]);
  });
  it('gives an oversize item a part of its own and never emits an empty part', () => {
    const parts = planParts([item(5, 1), item(100, 2), item(5, 3)], 25);
    assert.deepEqual(parts.map((p) => p.map((x) => x.id)), [[1], [2], [3]]);
    assert.deepEqual(planParts([], 25), []);
  });
  it('a part may hold exactly the limit', () => {
    assert.equal(planParts([item(10), item(15), item(1)], 25).length, 2);
  });
  it('every item lands in exactly one part', () => {
    const items = Array.from({ length: 100 }, (_, i) => item(1 + ((i * 37) % 23), i));
    const parts = planParts(items, 60);
    assert.deepEqual(parts.flat().map((x) => x.id), items.map((x) => x.id));
    for (const p of parts) assert.ok(p.length === 1 || p.reduce((s, x) => s + x.bytes, 0) <= 60);
  });
});

describe('entryName', () => {
  it('is ordered, unique per index, and filesystem-safe', () => {
    assert.equal(entryName(0, 'INV/2026-27/000025'), '001_INV_2026-27_000025.pdf');
    assert.equal(entryName(11, 'a b'), '012_a_b.pdf');
    assert.notEqual(entryName(0, 'same'), entryName(1, 'same'));
  });
  it('neutralises traversal and odd input', () => {
    for (const bad of ['../../etc/passwd', '..', '/abs/path', 'a\\b', 'é☃', '', '....', 'x'.repeat(500)]) {
      const n = entryName(2, bad);
      assert.match(n, /^003_[A-Za-z0-9._-]{1,80}\.pdf$/, JSON.stringify(bad));
      assert.ok(!n.includes('..') || !n.includes('/'), n);
      assert.ok(!n.includes('/') && !n.includes('\\'));
    }
  });
});

describe('buildZip', () => {
  const at = new Date('2026-10-12T09:02:07Z');
  const files = [
    { name: '001_a.pdf', data: Buffer.from('%PDF-1.4 first document body') },
    { name: '002_b.pdf', data: Buffer.alloc(70_000, 7) },
    { name: '003_c.pdf', data: Buffer.from([]) },
  ];

  it('produces a valid, uncompressed archive an independent reader can extract', async () => {
    const { bytes } = await buildZip(files, at);
    const read = await readZip(bytes);
    assert.deepEqual(read.map((e) => e.name), files.map((f) => f.name));
    for (const [i, e] of read.entries()) {
      assert.deepEqual(e.data, Buffer.from(files[i]!.data), `${e.name} content`);
      assert.equal(e.crc32 >>> 0, crc32(files[i]!.data) >>> 0, `${e.name} CRC-32`);
      assert.equal(e.compressionMethod, 0, 'STORE: PDFs are already compressed');
    }
  });

  it('is byte-deterministic, including across time zones', async () => {
    const saved = process.env['TZ'];
    try {
      process.env['TZ'] = 'UTC';
      const a = await buildZip(files, at);
      process.env['TZ'] = 'Asia/Kolkata';
      const b = await buildZip(files, at);
      process.env['TZ'] = 'America/Los_Angeles';
      const c = await buildZip(files, at);
      assert.equal(a.sha256, b.sha256);
      assert.equal(a.sha256, c.sha256);
    } finally {
      if (saved === undefined) delete process.env['TZ'];
      else process.env['TZ'] = saved;
    }
  });

  it('changes when the content changes', async () => {
    const a = await buildZip(files, at);
    const b = await buildZip([{ ...files[0]!, data: Buffer.from('%PDF-1.4 FIRST document body') }, files[1]!, files[2]!], at);
    assert.notEqual(a.sha256, b.sha256);
  });

  it('dosTime uses the IST wall clock regardless of host zone', () => {
    const d = dosTime(at); // 2026-10-12 14:32:07 IST
    assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2026, 9, 12, 14, 32]);
  });
});
