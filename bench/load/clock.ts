// A laptop that sleeps mid-run pauses the Docker VM: Postgres' wall clock jumps on resume while
// Node's monotonic clock (performance.now) does not. Any metric derived from database timestamps
// is then silently wrong (one run reported a p95 of 3,106 s for a 6-minute test). Compare the two
// clocks and flag the run instead of trusting it.
export function startClockGuard(): () => { jumpS: number; valid: boolean } {
  const wall0 = Date.now();
  const mono0 = performance.now();
  return () => {
    const jumpS = (Date.now() - wall0 - (performance.now() - mono0)) / 1000;
    return { jumpS: Math.round(jumpS * 10) / 10, valid: Math.abs(jumpS) < 5 };
  };
}

export function warnIfInvalid(label: string, g: { jumpS: number; valid: boolean }): void {
  if (!g.valid) {
    console.error(`!!! ${label}: wall clock and monotonic clock disagree by ${g.jumpS} s (machine slept?). DB-timestamp metrics are INVALID; rerun.`);
  }
}
