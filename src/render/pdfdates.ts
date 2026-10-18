// Chromium stamps /CreationDate and /ModDate with the render time (second resolution). That
// is the ONLY thing that made two renders of the same input differ in the Phase 1 test
// (docs/BENCHMARKS.md §6). Overwriting both with the capture time, in place and at the same
// length, makes output byte-reproducible without re-serialising the PDF (a parse+save of a
// multi-MB PDF would cost CPU and could shift offsets).

const DATE_RE = /\/(CreationDate|ModDate)\s*\(D:(\d{14})([+\-Z][^)]*)\)/g;

function pdfDate(d: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/**
 * Returns the PDF with both Info-dictionary dates set to `at` (UTC). `pinned` is false, and
 * the bytes are returned untouched, unless exactly one CreationDate and one ModDate were
 * found in the first 16 KB: if Chromium's layout ever changes we degrade to "not
 * reproducible", never to a corrupted file.
 */
export function pinPdfDates(pdf: Uint8Array, at: Date): { pdf: Uint8Array; pinned: boolean } {
  const head = Buffer.from(pdf.subarray(0, 16 * 1024)).toString('latin1');
  const matches = [...head.matchAll(DATE_RE)];
  const creation = matches.filter((m) => m[1] === 'CreationDate');
  const mod = matches.filter((m) => m[1] === 'ModDate');
  if (creation.length !== 1 || mod.length !== 1) return { pdf, pinned: false };

  const out = Buffer.from(pdf); // copy: never mutate the caller's buffer
  const stamp = pdfDate(at);
  for (const m of matches) {
    const tz = m[3] ?? '';
    const oldInner = `D:${m[2]}${tz}`;
    const newInner = `D:${stamp}+00'00'`;
    if (newInner.length !== oldInner.length) return { pdf, pinned: false }; // keep offsets intact
    const start = (m.index ?? 0) + m[0].indexOf(oldInner);
    out.write(newInner, start, 'latin1');
  }
  return { pdf: out, pinned: true };
}
