import { PDFDocument, StandardFonts } from 'pdf-lib';
import { setTimeout as sleep } from 'node:timers/promises';
import { type RenderOutput, type RenderRequest, type Renderer } from './renderer.js';

/**
 * Renderer for tests and for running the API/worker without Chromium. Produces a small valid
 * PDF whose bytes depend only on its input, so dedupe and ledger behaviour are testable.
 */
export class FakeRenderer implements Renderer {
  rendered = 0;
  constructor(
    private readonly opts: {
      delayMs?: number;
      /** Throw to simulate failures; receives the 1-based call number. */
      beforeRender?: (call: number, req: RenderRequest) => void | Promise<void>;
    } = {},
  ) {}

  async render(req: RenderRequest): Promise<RenderOutput> {
    const call = ++this.rendered;
    await this.opts.beforeRender?.(call, req);
    if (this.opts.delayMs) await sleep(this.opts.delayMs);
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.setCreationDate(new Date(0));
    doc.setModificationDate(new Date(0));
    doc.setProducer('fake-renderer');
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage();
    const items = req.data['items'];
    const rows = Array.isArray(items) ? items.length : 0;
    const number = String(req.data['invoiceNo'] ?? req.data['poNo']);
    page.drawText(`${req.templateVersion} ${req.documentType} ${number} rows=${rows}`, { x: 40, y: 780, size: 12, font });
    return { pdf: await doc.save(), rendererVersion: 'fake-renderer/1' };
  }

  async close(): Promise<void> {}
}
