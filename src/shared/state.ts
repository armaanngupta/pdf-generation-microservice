import type { JobStatus, RequestStatus } from './schemas.js';

// Job state machine (one row = one document render). `queued` appears as a target of
// `running` because both a retryable failure and a lease expiry re-queue the job.
const TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ['running'],
  running: ['done', 'queued', 'permanent_failed'],
  done: [],
  permanent_failed: [],
};

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(s: JobStatus): boolean {
  return TRANSITIONS[s].length === 0;
}

// Degradation ladder (04 C2 layer 4): retrying the same thing is not a strategy.
export const RENDER_STRATEGIES = ['single_pass', 'chunked', 'chunked_no_images'] as const;
export type RenderStrategy = (typeof RENDER_STRATEGIES)[number];
export const MAX_ATTEMPTS = RENDER_STRATEGIES.length; // 3, then permanent failure (F6)

/** Strategy for the Nth attempt (1-based). Returns null when the ladder is exhausted. */
export function strategyForAttempt(attempt: number): RenderStrategy | null {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError(`attempt must be >= 1, got ${attempt}`);
  return RENDER_STRATEGIES[attempt - 1] ?? null;
}

/** Where a job goes after attempt number `attempt` failed. */
export function afterFailure(attempt: number, retryable: boolean): 'queued' | 'permanent_failed' {
  return retryable && attempt < MAX_ATTEMPTS ? 'queued' : 'permanent_failed';
}

export interface StatusCounts {
  queued: number;
  running: number;
  done: number;
  permanentFailed: number;
}

/** Aggregate state of a request (single or bulk) from its jobs' states. */
export function summarizeRequest(c: StatusCounts): RequestStatus {
  const total = c.queued + c.running + c.done + c.permanentFailed;
  if (total === 0) throw new RangeError('request has no jobs');
  const active = c.queued + c.running;
  if (active > 0) return c.running > 0 || c.done + c.permanentFailed > 0 ? 'running' : 'queued';
  if (c.permanentFailed === 0) return 'done';
  return c.done === 0 ? 'failed' : 'partial';
}
