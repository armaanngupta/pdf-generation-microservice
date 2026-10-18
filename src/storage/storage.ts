import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/**
 * Object storage used by the API and workers. Production = S3 (put/get/exists/presigned GET);
 * LocalStorage below is the dev/test implementation with the same semantics, including
 * expiring signed download URLs.
 */
export interface Storage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  exists(key: string): Promise<boolean>;
  /** A time-limited URL the client downloads from directly; bytes never pass through the API. */
  presignGet(key: string, ttlSeconds: number): Promise<string>;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;

/** Rejects anything that could escape the storage root (traversal, absolute paths, empty segments). */
export function assertSafeKey(key: string): void {
  if (!KEY_RE.test(key) || key.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`unsafe storage key: ${JSON.stringify(key)}`);
  }
}

// Keys are content-addressed where possible so concurrent writers of the same object write
// identical bytes (snapshots), or distinct keys (PDFs include their own SHA-256).
export const snapshotKey = (contentHash: string): string => `snapshots/${contentHash.slice(0, 2)}/${contentHash}.json`;
export const manifestKey = (payloadHash: string): string => `requests/${payloadHash.slice(0, 2)}/${payloadHash}.json`;
export const documentKey = (contentHash: string, sha256: string): string =>
  `documents/${contentHash.slice(0, 2)}/${contentHash}/${sha256}.pdf`;

export class LocalStorage implements Storage {
  private readonly root: string;

  constructor(
    root: string,
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    assertSafeKey(key);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error(`key escapes storage root: ${key}`);
    return p;
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, path); // atomic: readers never see a partial object
  }

  async get(key: string): Promise<Uint8Array> {
    return readFile(this.pathFor(key));
  }

  async exists(key: string): Promise<boolean> {
    return stat(this.pathFor(key)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  /** Absolute path for streaming a validated, already-authorised download. */
  resolveForRead(key: string): string {
    return this.pathFor(key);
  }

  private sign(key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${key}\n${exp}`).digest('hex');
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    assertSafeKey(key);
    const exp = Math.floor(this.now() / 1000) + ttlSeconds;
    return `${this.baseUrl}/v1/files/${key}?exp=${exp}&sig=${this.sign(key, exp)}`;
  }

  /** True only for an unexpired URL signed by us for exactly this key. */
  verify(key: string, exp: number, sig: string): boolean {
    if (!Number.isFinite(exp) || exp * 1000 < this.now()) return false;
    const want = Buffer.from(this.sign(key, exp), 'hex');
    const got = Buffer.from(sig, 'hex');
    return want.length === got.length && timingSafeEqual(want, got);
  }
}
