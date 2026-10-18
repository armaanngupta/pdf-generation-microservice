import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeQr } from '../../test/qr-decode.js';
import { qrMatrix, qrSvgDataUri, verifyUrl } from './qr.js';

const HASH = 'ab'.repeat(32);

/** Rasterises the module matrix (what the SVG draws) into RGBA for an independent decoder. */
function rasterise(text: string, scale = 6, quiet = 4): { data: Uint8ClampedArray; width: number; height: number } {
  const m = qrMatrix(text);
  const dim = (m.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (!m.isDark(x, y)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = ((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx;
          data[px * 4] = data[px * 4 + 1] = data[px * 4 + 2] = 0;
        }
      }
    }
  }
  return { data, width: dim, height: dim };
}

describe('verifyUrl', () => {
  it('builds /v1/verify/<contentHash> and tolerates a trailing slash', () => {
    assert.equal(verifyUrl('https://verify.example.in', HASH), `https://verify.example.in/v1/verify/${HASH}`);
    assert.equal(verifyUrl('https://verify.example.in///', HASH), `https://verify.example.in/v1/verify/${HASH}`);
  });
  it('refuses anything that is not a content hash', () => {
    for (const bad of ['', 'abc', 'AB'.repeat(32), `${HASH}0`, `${'g'.repeat(64)}`]) {
      assert.throws(() => verifyUrl('https://x', bad), /contentHash/);
    }
  });
});

describe('QR code', () => {
  it('decodes back to the exact verify URL (independent decoder)', () => {
    const url = verifyUrl('https://verify.tranzact.example', HASH);
    const img = rasterise(url);
    const out = decodeQr(img.data, img.width, img.height);
    assert.ok(out, 'a QR decoder must be able to read it');
    assert.equal(out, url);
  });

  it('survives losing a few modules (error correction M), and a different URL decodes differently', () => {
    const url = verifyUrl('https://verify.tranzact.example', HASH);
    const img = rasterise(url, 8);
    // Smudge a 3x3-module block in the data area, away from the finder patterns.
    const m = qrMatrix(url);
    for (let dy = 0; dy < 24; dy++) for (let dx = 0; dx < 24; dx++) {
      const px = ((m.size >> 1) * 8 + 32 + dy) * img.width + (m.size >> 1) * 8 + 32 + dx;
      img.data[px * 4] = img.data[px * 4 + 1] = img.data[px * 4 + 2] = 255;
    }
    assert.equal(decodeQr(img.data, img.width, img.height), url);
    const other = rasterise(verifyUrl('https://verify.tranzact.example', 'cd'.repeat(32)));
    assert.notEqual(decodeQr(other.data, other.width, other.height), url);
  });

  it('is a deterministic, self-contained SVG data URI', () => {
    const url = verifyUrl('https://verify.tranzact.example', HASH);
    const a = qrSvgDataUri(url);
    assert.equal(a, qrSvgDataUri(url), 'same text, same bytes (cannot make renders differ)');
    assert.notEqual(a, qrSvgDataUri(verifyUrl('https://verify.tranzact.example', 'cd'.repeat(32))));
    assert.match(a, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/);
    const svg = Buffer.from(a.split(',')[1]!, 'base64').toString('utf8');
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(!/(href|src)=["']?https?:/.test(svg), 'no external references');
    assert.ok(!svg.includes('<script'));
  });
});
