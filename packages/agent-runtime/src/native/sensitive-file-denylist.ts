import path from 'node:path';

export interface SensitiveFileDenylistOptions {
  /** Home directory on the target execution node, used to expand `~` and match home-relative paths. */
  homeDir?: string;
  /**
   * Permits paths inside `~/<.farmslot*>` ONLY when the caller has already verified containment
   * inside a host-trusted `safeReadRoots` entry (for example `~/.farmslot/state/copilot-runtime`).
   * All other credential, env, key, and secret checks remain enforced.
   */
  allowFarmslotHomeRoot?: boolean;
  /**
   * When true (used for ask-mode safe-read auto-approval), also blocks singular `secret`,
   * `credential`, `token`, and `key-rotation` path segments.
   */
  strictSecretSubstrings?: boolean;
}

export interface SensitiveFileDenylistResult {
  blocked: boolean;
  reason?: string;
}

const ALLOWED_ENV_TEMPLATE_SUFFIXES = new Set(['.example', '.sample', '.template']);
const ENV_SECRET_VARIANTS = new Set([
  'local',
  'prod',
  'production',
  'dev',
  'development',
  'staging',
  'stage',
  'test',
  'secret',
  'secrets',
  'private',
  'override',
  'bak',
  'backup',
]);
const BLOCKED_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.azure']);
const BLOCKED_EXACT_FILENAMES = new Set(['.netrc', '.npmrc', '.pypirc', '.pgpass']);
const BLOCKED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'] as const;
const BLOCKED_KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const;
const BLOCKED_HOME_SUBTREES: ReadonlyArray<{ parts: readonly string[]; label: string }> = [
  { parts: ['.config', 'gh'], label: '~/.config/gh' },
  { parts: ['.config', 'op'], label: '~/.config/op' },
  { parts: ['.config', 'hub'], label: '~/.config/hub' },
  { parts: ['.config', 'gcloud'], label: '~/.config/gcloud' },
  { parts: ['.config', 'key-rotation'], label: '~/.config/key-rotation' },
  { parts: ['library', 'keychains'], label: '~/Library/Keychains' },
  // Tool CLIs keep their logins and tokens here.
  { parts: ['.expo'], label: '~/.expo' },
  { parts: ['.cursor'], label: '~/.cursor' },
  { parts: ['.pi'], label: '~/.pi' },
  { parts: ['.codex'], label: '~/.codex' },
  { parts: ['.claude'], label: '~/.claude' },
];
const FARM_HOME_SEGMENT = /^\.farmslot(?:-.+)?$/;
const BLOCKED_ETC_FILES = new Set([
  '/etc/shadow',
  '/etc/shadow-',
  '/etc/gshadow',
  '/etc/gshadow-',
  '/etc/master.passwd',
  '/etc/sudoers',
]);
const BLOCKED_ETC_PREFIXES = ['/etc/sudoers.d/', '/etc/ssh/'] as const;

/** Normalize an absolute or `~`-prefixed POSIX path; returns null if invalid or unexpandable. */
export function normalizeSensitivePath(rawPath: string, homeDir?: string): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  let expanded = trimmed;
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    const cleanHome = homeDir?.trim();
    if (!cleanHome || !cleanHome.startsWith('/') || cleanHome.includes('\0')) return null;
    const normalizedHome = path.posix.normalize(cleanHome).replace(/\/+$/, '') || '/';
    expanded = trimmed === '~' ? normalizedHome : `${normalizedHome}/${trimmed.slice(2)}`;
  }
  if (!expanded.startsWith('/')) return null;
  const normalized = path.posix.normalize(expanded);
  return normalized.startsWith('/') ? normalized : null;
}

function stripPrivatePrefix(lowerPath: string): string {
  return lowerPath.startsWith('/private/') ? lowerPath.slice('/private'.length) : lowerPath;
}

function matchesSubtree(
  segments: readonly string[],
  startIndex: number,
  parts: readonly string[],
): boolean {
  if (segments.length < startIndex + parts.length) return false;
  for (let i = 0; i < parts.length; i++) {
    if (segments[startIndex + i] !== parts[i]) return false;
  }
  return true;
}

function checkHomeSubtrees(
  lowerSegments: readonly string[],
  options: SensitiveFileDenylistOptions,
): SensitiveFileDenylistResult | null {
  const candidateOffsets: number[] = [];
  if (options.homeDir) {
    const normalizedHome = normalizeSensitivePath(options.homeDir);
    if (normalizedHome) {
      const homeParts = stripPrivatePrefix(normalizedHome.toLowerCase()).split('/').filter(Boolean);
      if (homeParts.length > 0 && matchesSubtree(lowerSegments, 0, homeParts)) {
        candidateOffsets.push(homeParts.length);
      }
    }
  }
  // Defense-in-depth for standard POSIX/macOS user homes even if homeDir differs or is omitted.
  if ((lowerSegments[0] === 'users' || lowerSegments[0] === 'home') && lowerSegments.length >= 2) {
    candidateOffsets.push(2);
  } else if (lowerSegments[0] === 'root') {
    candidateOffsets.push(1);
  }
  for (const offset of candidateOffsets) {
    for (const subtree of BLOCKED_HOME_SUBTREES) {
      if (matchesSubtree(lowerSegments, offset, subtree.parts)) {
        return { blocked: true, reason: `sensitive directory ${subtree.label}` };
      }
    }
    // Every farm home (default and `-<instance>` ones) holds gateway logins and provider keys.
    const top = lowerSegments[offset];
    if (!options.allowFarmslotHomeRoot && top && FARM_HOME_SEGMENT.test(top)) {
      return { blocked: true, reason: `sensitive farm home ~/${top}` };
    }
  }
  return null;
}

function checkSystemPaths(lowerNormalized: string): SensitiveFileDenylistResult | null {
  const canonical = stripPrivatePrefix(lowerNormalized);
  if (BLOCKED_ETC_FILES.has(canonical)) {
    return { blocked: true, reason: `sensitive system file ${canonical}` };
  }
  for (const prefix of BLOCKED_ETC_PREFIXES) {
    if (canonical === prefix.slice(0, -1) || canonical.startsWith(prefix)) {
      return { blocked: true, reason: `sensitive system directory ${prefix.slice(0, -1)}` };
    }
  }
  return null;
}

/**
 * `.env` and `.env.<anything but a template>`, `pool.env`-style files, and `<name>.env.<stage>`
 * copies such as `providers.env.local`. Code and config named after an env (`jest.env.js`,
 * `config.env.json`) and `.example`/`.sample`/`.template` copies are not secrets.
 */
function isEnvSecretName(base: string): boolean {
  if (base.endsWith('.env')) return true;
  if (base.startsWith('.env.')) return !ALLOWED_ENV_TEMPLATE_SUFFIXES.has(base.slice(4));
  const variant = /\.env\.(.+)$/.exec(base)?.[1];
  return variant !== undefined && variant.split('.').some((part) => ENV_SECRET_VARIANTS.has(part));
}

function checkBasename(
  base: string,
  strictSecretSubstrings: boolean,
): SensitiveFileDenylistResult | null {
  if (!base) return null;
  if (BLOCKED_EXACT_FILENAMES.has(base)) {
    return { blocked: true, reason: `sensitive credential file ${base}` };
  }
  if (isEnvSecretName(base)) {
    return { blocked: true, reason: `environment secret file ${base}` };
  }
  for (const ext of BLOCKED_EXTENSIONS) {
    if (base.endsWith(ext)) {
      return { blocked: true, reason: `key or certificate file (*${ext})` };
    }
  }
  for (const prefix of BLOCKED_KEY_PREFIXES) {
    if (
      base === prefix ||
      base.startsWith(`${prefix}.`) ||
      base.startsWith(`${prefix}_`) ||
      base.startsWith(`${prefix}-`)
    ) {
      return { blocked: true, reason: `SSH key file (${prefix}*)` };
    }
  }
  if (base.includes('credentials') || base.includes('secrets')) {
    return { blocked: true, reason: `sensitive filename (${base})` };
  }
  if (
    strictSecretSubstrings &&
    (base === 'key-rotation' ||
      base.includes('secret') ||
      base.includes('credential') ||
      base.includes('token'))
  ) {
    return { blocked: true, reason: `sensitive filename (${base})` };
  }
  return null;
}

/**
 * Checks a single path against the canonical sensitive-path denylist.
 * Callers MUST run this on both the lexical path and the realpath-resolved canonical path.
 */
export function checkSensitiveFileDenylist(
  candidatePath: string,
  options: SensitiveFileDenylistOptions = {},
): SensitiveFileDenylistResult {
  const normalized = normalizeSensitivePath(candidatePath, options.homeDir);
  if (!normalized) {
    return { blocked: true, reason: 'invalid external file path' };
  }
  const lowerNormalized = normalized.toLowerCase();
  const sysCheck = checkSystemPaths(lowerNormalized);
  if (sysCheck) return sysCheck;

  const lowerSegments = stripPrivatePrefix(lowerNormalized).split('/').filter(Boolean);
  for (const segment of lowerSegments) {
    if (BLOCKED_SEGMENTS.has(segment)) {
      return { blocked: true, reason: `sensitive directory ${segment}` };
    }
  }
  const homeCheck = checkHomeSubtrees(lowerSegments, options);
  if (homeCheck) return homeCheck;

  const strict = Boolean(options.strictSecretSubstrings);
  for (const segment of lowerSegments) {
    const nameCheck = checkBasename(segment, strict);
    if (nameCheck) return nameCheck;
  }
  return { blocked: false };
}

/** Checks both the lexical path and the realpath-resolved canonical path against the denylist. */
export function checkSensitiveFilePathAndRealpath(
  lexicalPath: string,
  canonicalPath: string,
  options: SensitiveFileDenylistOptions = {},
): SensitiveFileDenylistResult {
  const lexical = checkSensitiveFileDenylist(lexicalPath, options);
  if (lexical.blocked) return lexical;
  return checkSensitiveFileDenylist(canonicalPath, options);
}
