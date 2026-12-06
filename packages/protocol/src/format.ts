export type ByteUnit = 'B' | 'KB' | 'MB' | 'GB';

const BYTE_UNITS: readonly ByteUnit[] = ['B', 'KB', 'MB', 'GB'];

export interface FormatBytesOptions {
  /** Largest unit to scale up to. Defaults to `'GB'`. */
  maxUnit?: ByteUnit;
  /** Returned when `bytes` is null, undefined, NaN, infinite, or negative. Defaults to `'0 B'`. */
  invalidFallback?: string;
  /** Returned when `bytes === 0`. Defaults to `'0 B'`. */
  zeroFallback?: string;
  /**
   * When true, values >= 10 in KB/MB/GB omit the decimal digit (`12 MB` instead of `12.0 MB`).
   * Defaults to `false`.
   */
  compactPrecision?: boolean;
}

/**
 * Format a byte count into human-readable units (`B`, `KB`, `MB`, `GB`).
 */
export function formatBytes(
  bytes: number | null | undefined,
  options: FormatBytesOptions = {},
): string {
  const {
    maxUnit = 'GB',
    invalidFallback = '0 B',
    zeroFallback = '0 B',
    compactPrecision = false,
  } = options;
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) {
    return invalidFallback;
  }
  if (bytes === 0) {
    return zeroFallback;
  }
  const maxUnitIndex = Math.max(0, BYTE_UNITS.indexOf(maxUnit));
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < maxUnitIndex) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${compactPrecision ? value.toFixed(0) : value} B`;
  }
  const digits = compactPrecision && value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${BYTE_UNITS[unitIndex]}`;
}

export type DurationStyle = 'short' | 'precise' | 'minutes' | 'seconds' | 'rounded-minutes';

export interface FormatDurationOptions {
  /**
   * Formatting style:
   * - `'short'` (default): `500ms`, `42s`, `3m 5s`
   * - `'precise'`: `500ms`, `1.5s`, `1.1m`, `2.3h`
   * - `'minutes'`: `<1m`, `12m`, `1h 5m`
   * - `'seconds'`: `0s`, `42s`, `3m`, `3m 5s` (rounded seconds)
   * - `'rounded-minutes'`: `4m` (rounded minutes)
   */
  style?: DurationStyle;
  /** Returned when `ms` is null, undefined, NaN, infinite, negative, or zero (except `'seconds'`). */
  emptyFallback?: string;
}

function defaultEmptyFallback(style: DurationStyle): string {
  switch (style) {
    case 'precise':
      return '—';
    case 'minutes':
      return '-';
    case 'rounded-minutes':
      return '?';
    case 'short':
    case 'seconds':
      return '';
  }
}

/**
 * Format a duration in milliseconds using one of the shared Farmslot display styles.
 */
export function formatDuration(
  ms: number | null | undefined,
  options: FormatDurationOptions = {},
): string {
  const style = options.style ?? 'short';
  const emptyFallback = options.emptyFallback ?? defaultEmptyFallback(style);
  const allowZero = style === 'seconds';

  if (ms == null || !Number.isFinite(ms) || ms < 0 || (ms === 0 && !allowZero)) {
    return emptyFallback;
  }

  switch (style) {
    case 'precise': {
      if (ms < 1000) return `${ms}ms`;
      if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
      if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
      return `${(ms / 3_600_000).toFixed(1)}h`;
    }
    case 'minutes': {
      const mins = Math.floor(ms / 60_000);
      if (mins < 1) return '<1m';
      if (mins < 60) return `${mins}m`;
      const hrs = Math.floor(mins / 60);
      return `${hrs}h ${mins % 60}m`;
    }
    case 'rounded-minutes': {
      return `${Math.round(ms / 60_000)}m`;
    }
    case 'seconds': {
      const sec = Math.round(ms / 1000);
      if (sec < 60) return `${sec}s`;
      const min = Math.floor(sec / 60);
      const rem = sec % 60;
      return rem ? `${min}m ${rem}s` : `${min}m`;
    }
    case 'short': {
      if (ms < 1000) return `${ms}ms`;
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return `${sec}s`;
      const min = Math.floor(sec / 60);
      return `${min}m ${sec % 60}s`;
    }
  }
}

/**
 * Compact human duration: `1500` → `"1.5s"`, `65000` → `"1.1m"`, `<= 0` → `"—"`.
 */
export function formatPreciseDuration(ms: number | null | undefined): string {
  return formatDuration(ms, { style: 'precise' });
}

/**
 * Format the elapsed duration between two ISO timestamps.
 */
export function formatDurationBetween(
  startIso: string,
  endIso: string,
  options: FormatDurationOptions = {},
): string {
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return formatDuration(ms, { style: 'seconds', ...options });
}

/**
 * Compare two dotted numeric version strings (`"1.2.3"` vs `"1.10.0"`).
 * Returns negative if `a < b`, `0` if equal, positive if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (value: string) =>
    value
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0));
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * Return true when `candidate` is strictly newer than `baseline` (or when `baseline` is unset).
 */
export function isVersionNewer(candidate: string, baseline: string | null | undefined): boolean {
  if (!baseline) return true;
  return compareSemver(candidate, baseline) > 0;
}
