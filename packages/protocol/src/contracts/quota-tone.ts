/** Bar/text tone shared by every surface: >50% ok, >15% warn, else fail; unknown without a %. */
export function quotaTone(remaining: number | null): 'ok' | 'warn' | 'fail' | 'unknown' {
  if (remaining === null) return 'unknown';
  return remaining > 50 ? 'ok' : remaining > 15 ? 'warn' : 'fail';
}

/** Utilization tone for used-percentage bars: <80% ok, <95% warn, >=95% fail. */
export function utilizationTone(used: number | null): 'ok' | 'warn' | 'fail' | 'unknown' {
  if (used === null) return 'unknown';
  return used < 80 ? 'ok' : used < 95 ? 'warn' : 'fail';
}
