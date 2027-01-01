export const DEFAULT_BUILD_MAX_OLD_SPACE_MB = 3072;
export const BUILD_MAX_OLD_SPACE_ENV = 'FARMSLOT_BUILD_MAX_OLD_SPACE_MB';

function parsePositiveMb(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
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

function splitNodeOptions(rawOptions) {
  return rawOptions.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

/**
 * Computes `NODE_OPTIONS` for checkout and UI build steps.
 *
 * - If `FARMSLOT_BUILD_MAX_OLD_SPACE_MB` is set, uses that explicit cap in MB.
 * - Otherwise guarantees at least `minMb` (default 3072 MB) while preserving any larger
 *   `--max-old-space-size` and all unrelated flags already present in `NODE_OPTIONS`.
 */
export function buildNodeOptions(
  env = process.env,
  { minMb = DEFAULT_BUILD_MAX_OLD_SPACE_MB } = {},
) {
  const rawOptions = typeof env?.NODE_OPTIONS === 'string' ? env.NODE_OPTIONS.trim() : '';
  const tokens = rawOptions ? splitNodeOptions(rawOptions) : [];
  const kept = [];
  let existingMb = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const eqMatch = /^--max[-_]old[-_]space[-_]size=(.*)$/.exec(token);
    if (eqMatch) {
      const parsed = parsePositiveMb(eqMatch[1]);
      if (parsed !== null) existingMb = parsed;
      continue;
    }
    if (/^--max[-_]old[-_]space[-_]size$/.test(token)) {
      const parsed = parsePositiveMb(tokens[i + 1]);
      if (parsed !== null) {
        existingMb = parsed;
        i += 1;
      }
      continue;
    }
    kept.push(token);
  }
  const overrideMb = parseOverrideMb(env?.[BUILD_MAX_OLD_SPACE_ENV]);
  const targetMb = overrideMb !== null ? overrideMb : Math.max(minMb, existingMb ?? 0);
  kept.push(`--max-old-space-size=${targetMb}`);
  return kept.join(' ');
}
