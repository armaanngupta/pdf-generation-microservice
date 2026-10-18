import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LocalStorage, assertSafeKey, documentKey, snapshotKey } from './storage.js';

const mkStorage = (now = () => 1_000_000_000_000) =>
  new LocalStorage(mkdtempSync(join(tmpdir(), 'pdf-st-')), 'http://t', 'a-long-enough-secret', now);

describe('storage keys', () => {
  it('refuses anything that could escape the storage root', () => {
    for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'a//b', './a', 'a/./b', '', 'a b', 'a\\b', '..', 'a/..', '%2e%2e/x', 'a\0b']) {
      assert.throws(() => assertSafeKey(bad), /unsafe storage key/, JSON.stringify(bad));
    }
    for (const ok of ['snapshots/ab/abc.json', 'documents/ab/h/s.pdf', 'a.b-c_d/e']) assert.doesNotThrow(() => assertSafeKey(ok));
  });
  it('is enforced on every operation, not just presigning', async () => {
    const s = mkStorage();
    await assert.rejects(s.put('../escape', Buffer.from('x')), /unsafe/);
    await assert.rejects(s.get('../../etc/passwd'), /unsafe/);
    await assert.rejects(s.exists('/abs'), /unsafe/);
    await assert.rejects(s.presignGet('../x', 60), /unsafe/);
  });
  it('derives content-addressed keys', () => {
    const h = 'ab'.repeat(32);
    assert.equal(snapshotKey(h), `snapshots/ab/${h}.json`);
    assert.equal(documentKey(h, 'cd'.repeat(32)), `documents/ab/${h}/${'cd'.repeat(32)}.pdf`);
  });
});

describe('LocalStorage', () => {
  it('round-trips bytes and leaves no temp files behind', async () => {
    const s = mkStorage();
    await s.put('x/y/z.bin', Buffer.from([1, 2, 3]));
    assert.deepEqual(Buffer.from(await s.get('x/y/z.bin')), Buffer.from([1, 2, 3]));
    assert.equal(await s.exists('x/y/z.bin'), true);
    assert.equal(await s.exists('x/y/nope'), false);
    assert.deepEqual(readdirSync(s.resolveForRead('x/y')).filter((f) => f.endsWith('.tmp')), []);
  });
  it('signs URLs that expire and are bound to the key', async () => {
    let t = 1_000_000_000_000;
    const s = mkStorage(() => t);
    const u = new URL(await s.presignGet('a/b.pdf', 60));
    const exp = Number(u.searchParams.get('exp'));
    const sig = u.searchParams.get('sig') ?? '';
    assert.equal(s.verify('a/b.pdf', exp, sig), true);
    assert.equal(s.verify('a/other.pdf', exp, sig), false, 'signature is bound to the key');
    assert.equal(s.verify('a/b.pdf', exp + 1, sig), false, 'expiry cannot be extended');
    assert.equal(s.verify('a/b.pdf', exp, 'zz'), false, 'garbage signature');
    assert.equal(s.verify('a/b.pdf', exp, ''), false);
    t += 61_000;
    assert.equal(s.verify('a/b.pdf', exp, sig), false, 'expired');
  });
});
