// Prints a single-render request body for N invoice rows (for curl demos):
//   npx tsx scripts/payload.ts 25 [seed] [customerId]
import { invoiceToEnvelope } from '../src/shared/envelope.js';
import { makeInvoice } from '../src/shared/fixtures.js';

const rows = Number(process.argv[2] ?? 25);
const seed = Number(process.argv[3] ?? 1);
const customerId = process.argv[4] ?? 'demo-customer';
const { document } = invoiceToEnvelope(makeInvoice(rows, seed), `demo-${rows}-${seed}`);
process.stdout.write(JSON.stringify({ customerId, provenance: { capturedAt: new Date().toISOString() }, document }));
