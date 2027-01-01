import os from 'node:os';

export const DEFAULT_BUILD_MAX_OLD_SPACE_MB = 3072;
export const BUILD_MAX_OLD_SPACE_ENV = 'FARMSLOT_BUILD_MAX_OLD_SPACE_MB';

function parsePositiveMb(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parsePercentage(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : null;
}

function parseOverrideMb(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const value = parsePositiveMb(trimmed);
  if (value === null) {
    throw new Error(
      `Invalid ${BUILD_MAX_OLD_SPACE_ENV} value "${trimmed}": expected a positive integer in MB.`,
    );
  }
  return value;
}

/**
 * Tokenizes `NODE_OPTIONS` following Node's `ParseNodeOptionsEnvVar` rules:
 * splits on literal ASCII space (`' '`), double quotes delimit strings, backslash
 * escapes inside double quotes, and single quotes are literal characters.
 */
function parseNodeOptions(rawOptions) {
  const tokens = [];
  let i = 0;
  const len = rawOptions.length;
  while (i < len) {
    while (i < len && rawOptions[i] === ' ') i += 1;
    if (i >= len) break;
    const start = i;
    let unquoted = '';
    let inString = false;
    while (i < len) {
      const ch = rawOptions[i];
      if (inString) {
        if (ch === '\\' && i + 1 < len) {
          unquoted += rawOptions[i + 1];
          i += 2;
        } else if (ch === '"') {
          inString = false;
          i += 1;
        } else {
          unquoted += ch;
          i += 1;
        }
      } else if (ch === ' ') {
        break;
      } else if (ch === '"') {
        inString = true;
        i += 1;
      } else {
        unquoted += ch;
        i += 1;
      }
    }
    tokens.push({ raw: rawOptions.slice(start, i), unquoted });
  }
  return tokens;
}

const HEAP_SIZE_FLAGS = [
  { kind: 'oldSpace', re: /^--max[-_]old[-_]space[-_]size(?:=(.*))?$/ },
  { kind: 'heap', re: /^--max[-_]heap[-_]size(?:=(.*))?$/ },
  { kind: 'pct', re: /^--max[-_]old[-_]space[-_]size[-_]percentage(?:=(.*))?$/ },
];

function matchHeapFlag(unquoted) {
  for (const spec of HEAP_SIZE_FLAGS) {
    const match = spec.re.exec(unquoted);
    if (match) return { kind: spec.kind, inlineValue: match[1] };
  }
  return null;
}

function defaultConstrainedMemoryBytes() {
  return typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
}

function resolveEffectiveMemoryBytes(totalMemoryBytes, constrainedMemoryBytes) {
  if (
    Number.isFinite(constrainedMemoryBytes) &&
    constrainedMemoryBytes > 0 &&
    constrainedMemoryBytes < totalMemoryBytes
  ) {
    return constrainedMemoryBytes;
  }
  return totalMemoryBytes;
}

/**
 * Computes `NODE_OPTIONS` for checkout and UI build steps.
 *
 * - Normalizes `--max-old-space-size`, `--max-heap-size`, and `--max-old-space-size-percentage`
 *   into a single `--max-old-space-size` flag so percentage precedence and V8's three-way
 *   (`--max-heap-size` + `--max-old-space-size` + `--max-semi-space-size`) conflict cannot break
 *   child builds.
 * - If `FARMSLOT_BUILD_MAX_OLD_SPACE_MB` is set, uses that explicit cap in MB.
 * - Otherwise guarantees at least `minMb` (default 3072 MB) while preserving any larger
 *   inherited heap cap and all unrelated flags.
 */
export function buildNodeOptions(
  env = process.env,
  {
    minMb = DEFAULT_BUILD_MAX_OLD_SPACE_MB,
    totalMemoryBytes = os.totalmem(),
    constrainedMemoryBytes = defaultConstrainedMemoryBytes(),
  } = {},
) {
  const rawOptions = typeof env?.NODE_OPTIONS === 'string' ? env.NODE_OPTIONS : '';
  const tokens = parseNodeOptions(rawOptions);
  const kept = [];
  const effectiveMemoryBytes = resolveEffectiveMemoryBytes(
    totalMemoryBytes,
    constrainedMemoryBytes,
  );
  let oldSpaceMb = null;
  let heapMb = null;
  let percentageMb = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const { raw, unquoted } = tokens[i];
    const flag = matchHeapFlag(unquoted);
    if (!flag) {
      kept.push(raw);
      continue;
    }
    const nextToken = flag.inlineValue === undefined ? tokens[i + 1] : undefined;
    const rawValue = flag.inlineValue ?? nextToken?.unquoted;
    if (flag.kind === 'oldSpace' || flag.kind === 'heap') {
      const parsed = parsePositiveMb(rawValue);
      if (parsed !== null) {
        if (flag.kind === 'oldSpace') oldSpaceMb = parsed;
        else heapMb = parsed;
        if (flag.inlineValue === undefined) i += 1;
      }
    } else {
      const pct = parsePercentage(rawValue);
      if (pct !== null) {
        percentageMb = Math.floor((effectiveMemoryBytes / (1024 * 1024)) * (pct / 100));
        if (flag.inlineValue === undefined) i += 1;
      }
    }
  }

  const overrideMb = parseOverrideMb(env?.[BUILD_MAX_OLD_SPACE_ENV]);
  // Node gives --max-old-space-size-percentage precedence, and V8 prioritizes explicit
  // --max-old-space-size over --max-heap-size regardless of flag order.
  const inheritedMb = percentageMb ?? oldSpaceMb ?? heapMb ?? 0;
  const targetMb = overrideMb !== null ? overrideMb : Math.max(minMb, inheritedMb);
  kept.push(`--max-old-space-size=${targetMb}`);
  return kept.join(' ');
}
