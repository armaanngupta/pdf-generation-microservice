import QRCode from 'qrcode';

/**
 * The URL printed (as text and as a QR) in every document footer. It carries the CONTENT
 * hash (known before rendering, derived from the inputs only), never the hash of the PDF:
 * a PDF cannot contain its own hash without changing it (04 C5).
 *
 * OPERATIONAL REQUIREMENT: documents live ~8 years, so the host in `base` must keep resolving
 * for that long. Pick it deliberately; changing it later strands every PDF already issued.
 */
export function verifyUrl(base: string, contentHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(contentHash)) throw new Error('contentHash must be 64 lowercase hex chars');
  return `${base.replace(/\/+$/, '')}/v1/verify/${contentHash}`;
}

export interface QrMatrix {
  size: number;
  isDark(x: number, y: number): boolean;
}

export function qrMatrix(text: string): QrMatrix {
  // Level M recovers ~15% damage: robust to print, scan and fold, still a small symbol.
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const { size, data } = qr.modules;
  return { size, isDark: (x, y) => data[y * size + x] === 1 };
}

/**
 * A self-contained SVG data URI (no network, allowed by the renderer's request filter).
 * Deterministic: the same text always yields the same bytes, so it cannot make two renders
 * of the same document differ. Runs of dark modules in a row are merged into one rect.
 */
export function qrSvgDataUri(text: string, quiet = 4): string {
  const m = qrMatrix(text);
  const dim = m.size + quiet * 2;
  const rects: string[] = [];
  for (let y = 0; y < m.size; y++) {
    let x = 0;
    while (x < m.size) {
      if (!m.isDark(x, y)) {
        x++;
        continue;
      }
      let run = 1;
      while (x + run < m.size && m.isDark(x + run, y)) run++;
      rects.push(`M${x + quiet} ${y + quiet}h${run}v1h-${run}z`);
      x += run;
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="${dim}" height="${dim}" fill="#fff"/><path d="${rects.join('')}" fill="#000"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
