import puppeteer, { type Browser, type Page } from 'puppeteer';
import { checkData, lookupTemplate } from '../templates/registry.js';
import { qrSvgDataUri, verifyUrl } from '../verify/qr.js';
import {
  PermanentRenderError,
  type RenderOutput,
  type RenderRequest,
  type Renderer,
  TransientRenderError,
  formatIst,
} from './renderer.js';

interface Slot {
  browser: Browser | null;
  uses: number;
}

/**
 * One warm Chromium per slot (Phase 1: a cold launch costs ~1 CPU-s and ~260 MB more per
 * render than a warm browser). A slot is recycled after `recycleAfter` renders to bound
 * leaks, and replaced immediately if its browser died.
 */
export class BrowserPool {
  private readonly slots: Slot[];
  private readonly free: Slot[];
  private readonly waiters: ((s: Slot) => void)[] = [];
  private version: string | null = null;
  private closed = false;

  constructor(
    size: number,
    private readonly recycleAfter: number,
    private readonly launch: () => Promise<Browser> = defaultLaunch,
  ) {
    this.slots = Array.from({ length: size }, () => ({ browser: null, uses: 0 }));
    this.free = [...this.slots];
  }

  get browserVersion(): string | null {
    return this.version;
  }

  private acquire(): Promise<Slot> {
    if (this.closed) return Promise.reject(new Error('browser pool closed'));
    const s = this.free.pop();
    if (s) return Promise.resolve(s);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private release(s: Slot): void {
    const w = this.waiters.shift();
    if (w) w(s);
    else this.free.push(s);
  }

  async run<T>(fn: (browser: Browser, kill: () => void) => Promise<T>): Promise<T> {
    const slot = await this.acquire();
    try {
      if (slot.browser && (slot.uses >= this.recycleAfter || !slot.browser.connected)) {
        await slot.browser.close().catch(() => undefined);
        slot.browser = null;
      }
      if (!slot.browser) {
        slot.browser = await this.launch();
        slot.uses = 0;
        this.version ??= await slot.browser.version();
      }
      slot.uses++;
      const b = slot.browser;
      return await fn(b, () => b.process()?.kill('SIGKILL'));
    } catch (e) {
      // A crashed or killed browser must not be handed to the next job.
      if (slot.browser && !slot.browser.connected) slot.browser = null;
      throw e;
    } finally {
      this.release(slot);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.slots.map((s) => s.browser?.close().catch(() => undefined)));
  }
}

function defaultLaunch(): Promise<Browser> {
  return puppeteer.launch({
    headless: true,
    // Talk to Chromium over a pipe instead of a websocket: when this process dies (OOM-kill,
    // SIGKILL, crash) the pipe closes and Chromium exits with it. With the default websocket the
    // browser outlived a SIGKILLed worker, leaving ~11 orphaned processes per browser holding
    // memory next to Django (found by test/chaos/kill-worker.test.ts).
    pipe: true,
    // --no-sandbox is acceptable only inside the dedicated pdf.slice / container (09 §D.2).
    args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  });
}

const ALLOWED_URL = /^(about:blank$|data:(image|font)\/)/;

/**
 * Blocks every request except about:blank and inline image/font data (04 C7): the renderer
 * is a browser executing semi-trusted content and must have no network channel at all.
 */
export async function installNetworkBlock(page: Page, onBlocked: (url: string) => void): Promise<void> {
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    if (ALLOWED_URL.test(r.url())) void r.continue();
    else {
      onBlocked(r.url());
      void r.abort('blockedbyclient');
    }
  });
}

export class PuppeteerRenderer implements Renderer {
  blockedRequests = 0;
  private readonly pool: BrowserPool;

  /** Mutable so tests can shorten it; production sets it once from config. */
  timeoutMs: number;
  private readonly verifyBaseUrl: string;

  constructor(opts: {
    concurrency: number;
    timeoutMs: number;
    /** Public base URL printed in every footer QR. Must stay valid for the documents' lifetime. */
    verifyBaseUrl: string;
    recycleAfter?: number;
    launch?: () => Promise<Browser>;
  }) {
    this.timeoutMs = opts.timeoutMs;
    this.verifyBaseUrl = opts.verifyBaseUrl;
    this.pool = new BrowserPool(opts.concurrency, opts.recycleAfter ?? 200, opts.launch);
  }

  /**
   * The exact HTML that render() prints. Public so tests can inspect (and screenshot) what the
   * PDF is made from instead of re-implementing it. Throws PermanentRenderError on bad input.
   */
  buildHtml(req: RenderRequest): string {
    const t = lookupTemplate(req.documentType, req.templateVersion);
    if (!t.ok) throw new PermanentRenderError(t.code, t.message);
    const checked = checkData(t.def, req.data);
    if (!checked.ok) throw new PermanentRenderError('invalid_document', checked.message);
    // The QR points at the CONTENT hash, which exists before rendering and cannot change the
    // bytes it is embedded in (a hash of the PDF could not be printed inside the PDF).
    const url = verifyUrl(this.verifyBaseUrl, req.contentHash);
    return t.def.html(checked.data, {
      templateVersion: req.templateVersion,
      capturedAt: formatIst(req.capturedAt),
      verifyUrl: url,
      qrDataUri: qrSvgDataUri(url),
    });
  }

  async render(req: RenderRequest): Promise<RenderOutput> {
    const html = this.buildHtml(req);

    return this.pool.run(async (browser, kill) => {
      const page = await browser.newPage();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        kill(); // kill the browser; rejecting the promise alone would leave it spinning
      }, this.timeoutMs);
      try {
        await page.setJavaScriptEnabled(false);
        // The renderer is a browser executing semi-trusted content: no network at all (04 C7).
        await installNetworkBlock(page, () => this.blockedRequests++);
        await page.setContent(html, { waitUntil: 'load', timeout: this.timeoutMs });
        const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, timeout: this.timeoutMs });
        return { pdf, rendererVersion: `puppeteer-24.1.0/${this.pool.browserVersion ?? 'chrome'}` };
      } catch (e) {
        if (timedOut) throw new TransientRenderError('render_timeout', `render exceeded ${this.timeoutMs} ms`);
        const msg = e instanceof Error ? e.message : String(e);
        throw new TransientRenderError('render_failed', msg.slice(0, 300));
      } finally {
        clearTimeout(timer);
        await page.close().catch(() => undefined);
      }
    });
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}
