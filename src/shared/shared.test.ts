import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bytesSha256, canonicalJson, contentHash } from './hash.js';
import { BulkRenderRequest, SingleRenderRequest } from './schemas.js';
import { afterFailure, canTransition, isTerminal, strategyForAttempt, summarizeRequest } from './state.js';
import { amountInWords, makeInvoice } from './fixtures.js';

const prov = { capturedAt: '2026-10-12T14:32:07+05:30' };
const env = (docId: string) => ({
  docId,
  documentType: 'tax_invoice' as const,
  templateVersion: 'invoice-gst@3.2.1',
  data: { invoiceNo: 'INV/1', total: 1200 },
});

describe('canonicalJson / contentHash', () => {
  it('ignores key order', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
  it('keeps array order', () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });
  it('rejects what JSON cannot represent', () => {
    assert.throws(() => canonicalJson({ a: undefined }));
    assert.throws(() => canonicalJson({ a: Number.NaN }));
    assert.throws(() => canonicalJson({ a: new Date(0) }));
    assert.throws(() => canonicalJson({ a: 1n }));
  });
  it('hash depends on template version and data, not docId or provenance', () => {
    const a = env('doc-1');
    const b = env('doc-2'); // different docId, same content
    assert.equal(contentHash(a), contentHash(b));
    assert.notEqual(contentHash(a), contentHash({ ...a, templateVersion: 'invoice-gst@3.2.2' }));
    assert.notEqual(contentHash(a), contentHash({ ...a, data: { ...a.data, total: 1201 } }));
  });
  it('is stable for a realistic invoice and sensitive to a single changed paise', () => {
    const inv = makeInvoice(25);
    // capturedAt lives in the provenance, not the hashed data (see hash.ts)
    const { capturedAt: _omit, ...data } = inv;
    const h1 = contentHash({ templateVersion: inv.templateVersion, data });
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.equal(h1, contentHash({ templateVersion: inv.templateVersion, data: structuredClone(data) }));
    const tweaked = structuredClone(data);
    tweaked.items[0]!.totalPaise += 1;
    assert.notEqual(h1, contentHash({ templateVersion: inv.templateVersion, data: tweaked }));
  });
  it('bytesSha256 matches a known vector', () => {
    assert.equal(
      bytesSha256(Buffer.from('abc')),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('request schemas', () => {
  it('accepts a single request', () => {
    SingleRenderRequest.parse({ customerId: 'c1', provenance: prov, document: env('d1') });
  });
  it('rejects unknown fields (strict)', () => {
    assert.throws(() => SingleRenderRequest.parse({ customerId: 'c1', provenance: prov, document: env('d1'), x: 1 }));
  });
  it('bulk: 1..100 documents, unique docIds', () => {
    const docs = (n: number) => Array.from({ length: n }, (_, i) => env(`d${i}`));
    BulkRenderRequest.parse({ customerId: 'c1', provenance: prov, documents: docs(100) });
    assert.throws(() => BulkRenderRequest.parse({ customerId: 'c1', provenance: prov, documents: docs(101) }));
    assert.throws(() => BulkRenderRequest.parse({ customerId: 'c1', provenance: prov, documents: [] }));
    assert.throws(() =>
      BulkRenderRequest.parse({ customerId: 'c1', provenance: prov, documents: [env('x'), env('x')] }),
    );
  });
  it('rejects a malformed template version and a non-ISO capture time', () => {
    assert.throws(() => SingleRenderRequest.parse({ customerId: 'c', provenance: prov, document: { ...env('d'), templateVersion: 'latest' } }));
    assert.throws(() => SingleRenderRequest.parse({ customerId: 'c', provenance: { capturedAt: 'yesterday' }, document: env('d') }));
  });
});

describe('job state machine', () => {
  it('allows only the defined transitions', () => {
    assert.ok(canTransition('queued', 'running'));
    assert.ok(canTransition('running', 'done'));
    assert.ok(canTransition('running', 'queued')); // retry or lease expiry
    assert.ok(canTransition('running', 'permanent_failed'));
    assert.ok(!canTransition('queued', 'done'));
    assert.ok(!canTransition('done', 'queued'));
    assert.ok(!canTransition('permanent_failed', 'running'));
    assert.ok(isTerminal('done') && isTerminal('permanent_failed') && !isTerminal('running'));
  });
  it('walks the degradation ladder then gives up', () => {
    assert.equal(strategyForAttempt(1), 'single_pass');
    assert.equal(strategyForAttempt(2), 'chunked');
    assert.equal(strategyForAttempt(3), 'chunked_no_images');
    assert.equal(strategyForAttempt(4), null);
    assert.throws(() => strategyForAttempt(0));
  });
  it('retries retryable failures until the ladder is exhausted', () => {
    assert.equal(afterFailure(1, true), 'queued');
    assert.equal(afterFailure(2, true), 'queued');
    assert.equal(afterFailure(3, true), 'permanent_failed');
    assert.equal(afterFailure(1, false), 'permanent_failed');
  });
  it('summarises a request from its jobs', () => {
    const c = (queued: number, running: number, done: number, permanentFailed: number) => ({ queued, running, done, permanentFailed });
    assert.equal(summarizeRequest(c(100, 0, 0, 0)), 'queued');
    assert.equal(summarizeRequest(c(98, 2, 0, 0)), 'running');
    assert.equal(summarizeRequest(c(50, 0, 50, 0)), 'running');
    assert.equal(summarizeRequest(c(0, 0, 100, 0)), 'done');
    assert.equal(summarizeRequest(c(0, 0, 97, 3)), 'partial');
    assert.equal(summarizeRequest(c(0, 0, 0, 5)), 'failed');
    assert.throws(() => summarizeRequest(c(0, 0, 0, 0)));
  });
});

describe('amountInWords', () => {
  it('uses Indian numbering and handles amounts below one rupee', () => {
    assert.equal(amountInWords(0), 'Zero Rupees Only');
    assert.equal(amountInWords(15), 'Zero Rupees and Fifteen Paise Only');
    assert.equal(amountInWords(10_000_000), 'One Lakh Rupees Only');
    assert.equal(amountInWords(2_789_335_800), 'Two Crore Seventy Eight Lakh Ninety Three Thousand Three Hundred Fifty Eight Rupees Only');
    assert.equal(amountInWords(12_345), 'One Hundred Twenty Three Rupees and Forty Five Paise Only');
  });
});
