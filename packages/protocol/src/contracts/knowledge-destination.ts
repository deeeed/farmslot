import { isRecord } from '../recipe/common.js';

/** A single target repository and repo-relative file path for domain learnings. */
export interface KnowledgeDestinationEntry {
  repo: string;
  path: string;
}

/** Multi-domain routing map for `vars.knowledge_destination`. */
export interface DomainKnowledgeDestinationConfig {
  default?: KnowledgeDestinationEntry;
  by_domain?: Record<string, KnowledgeDestinationEntry>;
}

/** Valid forms of `vars.knowledge_destination` in `project.json`. */
export type KnowledgeDestinationConfig =
  | KnowledgeDestinationEntry
  | DomainKnowledgeDestinationConfig;

export type ParsedKnowledgeDestinationConfig =
  | { kind: 'absent' }
  | { kind: 'malformed' }
  | { kind: 'flat'; entry: KnowledgeDestinationEntry }
  | {
      kind: 'domain-map';
      default?: KnowledgeDestinationEntry;
      byDomain: Record<string, KnowledgeDestinationEntry>;
    };

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Validate a non-empty repository identifier without ASCII control characters. */
export function isValidKnowledgeRepo(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

/** Normalize a domain identifier consistently across config and routing lookups. */
export function normalizeKnowledgeDomain(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validate a repo-relative path for a knowledge destination or library `knowledge_path`.
 * Rejects blank strings, absolute paths, Windows drive prefixes, backslashes, control
 * characters (including NUL), empty path segments, and `.` / `..` traversal segments.
 */
export function isValidKnowledgeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** Parse and validate a single `{ repo, path }` destination entry. */
export function parseKnowledgeDestinationEntry(raw: unknown): KnowledgeDestinationEntry | null {
  if (!isRecord(raw)) return null;
  if (!Object.keys(raw).every((key) => key === 'repo' || key === 'path')) return null;
  if (!isValidKnowledgeRepo(raw.repo) || !isValidKnowledgeRelativePath(raw.path)) return null;
  return { repo: raw.repo.trim(), path: raw.path.trim() };
}

/**
 * Parse and validate `vars.knowledge_destination` in either flat `{ repo, path }` form or
 * domain-aware `{ default?, by_domain? }` form.
 */
export function parseKnowledgeDestinationConfig(raw: unknown): ParsedKnowledgeDestinationConfig {
  if (raw === undefined) return { kind: 'absent' };
  if (!isRecord(raw)) return { kind: 'malformed' };

  const keys = Object.keys(raw);
  if (keys.length === 0) return { kind: 'malformed' };

  const hasFlatKeys = 'repo' in raw || 'path' in raw;
  const hasDomainKeys = 'default' in raw || 'by_domain' in raw;
  if (hasFlatKeys && hasDomainKeys) return { kind: 'malformed' };

  if (hasFlatKeys) {
    const entry = parseKnowledgeDestinationEntry(raw);
    return entry ? { kind: 'flat', entry } : { kind: 'malformed' };
  }

  if (!keys.every((key) => key === 'default' || key === 'by_domain')) {
    return { kind: 'malformed' };
  }

  let defaultEntry: KnowledgeDestinationEntry | undefined;
  if ('default' in raw && raw.default !== undefined) {
    const parsed = parseKnowledgeDestinationEntry(raw.default);
    if (!parsed) return { kind: 'malformed' };
    defaultEntry = parsed;
  }

  const byDomain: Record<string, KnowledgeDestinationEntry> = {};
  if ('by_domain' in raw && raw.by_domain !== undefined) {
    if (!isRecord(raw.by_domain)) return { kind: 'malformed' };
    for (const [rawDomain, rawEntry] of Object.entries(raw.by_domain)) {
      const domain = normalizeKnowledgeDomain(rawDomain);
      if (!domain || Object.hasOwn(byDomain, domain)) return { kind: 'malformed' };
      const parsed = parseKnowledgeDestinationEntry(rawEntry);
      if (!parsed) return { kind: 'malformed' };
      Object.defineProperty(byDomain, domain, {
        value: parsed,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  if (!defaultEntry && Object.keys(byDomain).length === 0) {
    return { kind: 'malformed' };
  }

  return {
    kind: 'domain-map',
    ...(defaultEntry ? { default: defaultEntry } : {}),
    byDomain,
  };
}

/**
 * Validate optional domain-routing fields (`domains`, `repo`, `knowledge_path`) on a
 * `recipe.libraries[]` entry. Returns the first invalid field name, or `null` when valid.
 */
export function invalidRecipeLibraryRoutingField(
  library: Record<string, unknown>,
): 'domains' | 'repo' | 'knowledge_path' | null {
  if (
    library.domains !== undefined &&
    (!Array.isArray(library.domains) ||
      !library.domains.every((entry) => typeof entry === 'string' && entry.trim().length > 0))
  ) {
    return 'domains';
  }
  if (library.repo !== undefined && !isValidKnowledgeRepo(library.repo)) {
    return 'repo';
  }
  if (
    library.knowledge_path !== undefined &&
    !isValidKnowledgeRelativePath(library.knowledge_path)
  ) {
    return 'knowledge_path';
  }
  return null;
}
