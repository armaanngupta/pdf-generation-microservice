export interface RenderRequest {
  documentType: string;
  templateVersion: string;
  /** sha256(templateVersion + canonical data): what the footer QR points at (known pre-render). */
  contentHash: string;
  /** Validated by the renderer against the template's schema. */
  data: Record<string, unknown>;
  capturedAt: Date;
  strategy: 'single_pass' | 'chunked' | 'chunked_no_images';
}

export interface RenderOutput {
  pdf: Uint8Array;
  /** Recorded in the ledger so a change of renderer build is visible in the audit trail. */
  rendererVersion: string;
}

export interface Renderer {
  render(req: RenderRequest): Promise<RenderOutput>;
  close(): Promise<void>;
}

/** Retrying cannot help (bad input, unknown template, corrupt snapshot). Fail the job now. */
export class PermanentRenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PermanentRenderError';
  }
}

/** Might succeed on another attempt (browser crash, timeout, transient I/O). */
export class TransientRenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TransientRenderError';
  }
}

/** "12-Oct-2026 14:32:07 IST": what the PDF footer prints as "Data as of". */
export function formatIst(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p['day']}-${p['month']}-${p['year']} ${p['hour']}:${p['minute']}:${p['second']} IST`;
}
