import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import puppeteer, { type Browser } from 'puppeteer';
import { renderInvoiceHtml } from '../src/templates/index.js';
import type { InvoiceSnapshot } from '../src/shared/types.js';

export { sleep };

export function launchBrowser(opts: { disableDevShm: boolean }): Promise<Browser> {
  const args = ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'];
  if (opts.disableDevShm) args.push('--disable-dev-shm-usage');
  return puppeteer.launch({ headless: true, args });
}

// ---- CPU accounting -------------------------------------------------------------
// C (CPU-seconds per render) is read from the container's cgroup, which captures every
// Chromium process including renderers that exit mid-run (per-PID /proc sampling would
// lose those). Inside `docker run --cpus=N` this is the container's cumulative usage.

export async function cgroupCpuSeconds(): Promise<number | null> {
  try {
    const s = await readFile('/sys/fs/cgroup/cpu.stat', 'utf8');
    const m = /usage_usec (\d+)/.exec(s);
    if (m?.[1]) return Number(m[1]) / 1e6;
  } catch {
    /* cgroup v1 fallback below */
  }
  try {
    const s = await readFile('/sys/fs/cgroup/cpuacct/cpuacct.usage', 'utf8');
    return Number(s) / 1e9;
  } catch {
    return null;
  }
}

export async function cgroupOomKills(): Promise<number | null> {
  try {
    const s = await readFile('/sys/fs/cgroup/memory.events', 'utf8');
    const m = /oom_kill (\d+)/.exec(s);
    return m?.[1] ? Number(m[1]) : null;
  } catch {
    /* cgroup v1 fallback below */
  }
  try {
    const s = await readFile('/sys/fs/cgroup/memory/memory.oom_control', 'utf8');
    const m = /oom_kill (\d+)/.exec(s);
    return m?.[1] ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export async function cgroupLimits(): Promise<{ cpuMax: string | null; memMax: string | null }> {
  const rd = async (p: string): Promise<string | null> =>
    readFile(p, 'utf8').then((s) => s.trim()).catch(() => null);
  const quota = await rd('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
  const period = await rd('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
  return {
    cpuMax: (await rd('/sys/fs/cgroup/cpu.max')) ?? (quota && period ? `${quota} ${period}` : null),
    memMax: (await rd('/sys/fs/cgroup/memory.max')) ?? (await rd('/sys/fs/cgroup/memory/memory.limit_in_bytes')),
  };
}

// ---- Memory sampling ------------------------------------------------------------
// Sums RSS and PSS over every process in the container. PSS divides shared pages among
// the processes sharing them, so it does not double-count Chromium's shared mappings;
// RSS does. Report both: PSS is the better "real footprint", RSS the conservative one.

export interface MemSample {
  rssKb: number;
  pssKb: number;
}

export async function sampleMem(): Promise<MemSample> {
  const pids = (await readdir('/proc')).filter((d) => /^\d+$/.test(d));
  let rssKb = 0;
  let pssKb = 0;
  await Promise.all(
    pids.map(async (pid) => {
      try {
        const s = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
        const rss = /^Rss:\s+(\d+) kB/m.exec(s)?.[1];
        const pss = /^Pss:\s+(\d+) kB/m.exec(s)?.[1];
        if (rss) rssKb += Number(rss);
        if (pss) pssKb += Number(pss);
      } catch {
        /* process exited or unreadable */
      }
    }),
  );
  return { rssKb, pssKb };
}

export class MemSampler {
  peakRssKb = 0;
  peakPssKb = 0;
  private running = false;
  private loop: Promise<void> = Promise.resolve();

  start(intervalMs = 50): void {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        const s = await sampleMem();
        if (s.rssKb > this.peakRssKb) this.peakRssKb = s.rssKb;
        if (s.pssKb > this.peakPssKb) this.peakPssKb = s.pssKb;
        await sleep(intervalMs);
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }
}

// ---- Rendering ------------------------------------------------------------------

export interface RenderResult {
  ok: boolean;
  wallMs: number;
  bytes?: Uint8Array;
  error?: string;
}

export async function renderOnce(
  browser: Browser,
  invoice: InvoiceSnapshot,
  timeoutMs: number,
): Promise<RenderResult> {
  const t0 = performance.now();
  let page;
  try {
    const html = renderInvoiceHtml(invoice);
    page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs });
    const bytes = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      timeout: timeoutMs,
    });
    return { ok: true, wallMs: performance.now() - t0, bytes };
  } catch (e) {
    return { ok: false, wallMs: performance.now() - t0, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await page?.close().catch(() => undefined);
  }
}

// ---- Stats ----------------------------------------------------------------------

export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx] ?? NaN;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}
