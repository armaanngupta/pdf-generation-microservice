import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pinPdfDates } from './pdfdates.js';
import { formatIst } from './renderer.js';

// A minimal stand-in for Chromium's Info dictionary (what Phase 1 saw at byte ~246).
const pdfWith = (c: string, m: string, extra = ''): Buffer =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj\n<</Producer (Skia/PDF m132)\n/CreationDate (D:${c}+00'00')\n/ModDate (D:${m}+00'00')${extra}>>\nendobj\n` +
      'BODY-BYTES-THAT-MUST-NOT-CHANGE\n',
    'latin1',
  );

describe('pinPdfDates', () => {
  const at = new Date('2026-10-12T09:02:07Z');

  it('overwrites both dates in place without changing the length', () => {
    const src = pdfWith('20261017155540', '20261017155540');
    const { pdf, pinned } = pinPdfDates(src, at);
    assert.equal(pinned, true);
    assert.equal(pdf.length, src.length);
    const s = Buffer.from(pdf).toString('latin1');
    assert.match(s, /\/CreationDate \(D:20261012090207\+00'00'\)/);
    assert.match(s, /\/ModDate \(D:20261012090207\+00'00'\)/);
    assert.ok(s.endsWith('BODY-BYTES-THAT-MUST-NOT-CHANGE\n'));
  });

  it('makes renders from different seconds identical, and does not mutate its input', () => {
    const a = pdfWith('20261017155540', '20261017155540');
    const b = pdfWith('20261017155541', '20261017155541');
    const before = Buffer.from(a);
    assert.notDeepEqual(a, b);
    assert.deepEqual(Buffer.from(pinPdfDates(a, at).pdf), Buffer.from(pinPdfDates(b, at).pdf));
    assert.deepEqual(a, before);
  });

  it('refuses to guess: unexpected layouts are returned untouched', () => {
    const none = Buffer.from('%PDF-1.4\nno info dictionary here\n', 'latin1');
    assert.equal(pinPdfDates(none, at).pinned, false);
    const dup = Buffer.concat([pdfWith('20261017155540', '20261017155540'), pdfWith('20261017155540', '20261017155540')]);
    assert.equal(pinPdfDates(dup, at).pinned, false, 'two Info dicts is ambiguous');
    const odd = Buffer.from(`%PDF\n/CreationDate (D:20261017155540Z)\n/ModDate (D:20261017155540Z)\n`, 'latin1');
    assert.equal(pinPdfDates(odd, at).pinned, false, 'different timezone suffix length would shift offsets');
  });
});

describe('formatIst', () => {
  it('prints the footer timestamp in IST', () => {
    assert.equal(formatIst(new Date('2026-10-12T09:02:07Z')), '12-Oct-2026 14:32:07 IST');
  });
});
