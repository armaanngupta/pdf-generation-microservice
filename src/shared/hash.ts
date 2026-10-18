import { createHash } from 'node:crypto';
import type { DocumentEnvelope } from './schemas.js';

/**
 * Deterministic JSON: object keys sorted, no whitespace. Rejects values that JSON
 * cannot represent faithfully (undefined, NaN, Infinity, functions, bigint, Date, ...)
 * rather than silently dropping or coercing them: a hash input must be unambiguous.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`non-finite number in canonical JSON: ${value}`);
      return JSON.stringify(value); // -0 serialises as "0"
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('only plain objects are allowed in canonical JSON');
      }
      const obj = value as Record<string, unknown>;
      const parts = Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
      return `{${parts.join(',')}}`;
    }
    default:
      throw new TypeError(`unsupported type in canonical JSON: ${typeof value}`);
  }
}

/**
 * Idempotency / dedupe key for one document: sha256(templateVersion + "\n" + canonical(data)).
 *
 * Inputs are ONLY the template version and the document data. Provenance (capturedAt,
 * dbTxid, sourceVersions) and docId are excluded on purpose: capturedAt differs on every
 * request, so including it would mean identical content never dedupes (09 §D.5, 08 S6).
 */
export function contentHash(doc: Pick<DocumentEnvelope, 'templateVersion' | 'data'>): string {
  return createHash('sha256').update(`${doc.templateVersion}\n${canonicalJson(doc.data)}`).digest('hex');
}

/** SHA-256 of the final PDF bytes: what the tamper-evidence ledger records. */
export function bytesSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
