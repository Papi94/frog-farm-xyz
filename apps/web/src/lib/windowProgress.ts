/** Elapsed fraction of an open rate-limit window, clamped for snapshots either side of its bounds. */
export function windowProgress(now: bigint, reset: bigint, seconds: number): number | undefined {
  if (reset <= 0n || seconds <= 0) return undefined;
  const length = BigInt(seconds);
  const elapsed = now - (reset - length);
  if (elapsed <= 0n) return 0;
  if (elapsed >= length) return 100;
  return Number((elapsed * 10_000n) / length) / 100;
}
