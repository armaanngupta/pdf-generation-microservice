import yauzl from 'yauzl';

export interface ReadEntry {
  name: string;
  data: Buffer;
  /** CRC-32 recorded in the archive; yauzl does not verify it, so callers compare it. */
  crc32: number;
  compressionMethod: number;
}

/** Reads a ZIP with yauzl (a different implementation from the yazl writer under test). */
export function readZip(buf: Buffer): Promise<ReadEntry[]> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zf) => {
      if (err) return reject(err);
      const out: ReadEntry[] = [];
      zf.on('error', reject);
      zf.on('end', () => resolve(out));
      zf.on('entry', (entry: yauzl.Entry) => {
        zf.openReadStream(entry, (e, stream) => {
          if (e) return reject(e);
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => {
            out.push({ name: entry.fileName, data: Buffer.concat(chunks), crc32: entry.crc32, compressionMethod: entry.compressionMethod });
            zf.readEntry();
          });
        });
      });
      zf.readEntry();
    });
  });
}
