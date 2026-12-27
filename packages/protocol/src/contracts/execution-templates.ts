import { isRecord as isPlainRecord } from '../recipe/common.js';

/** Portable execution-template contracts shared by control planes and workers. */

export type ExecutionTemplateRunMode = 'autonomous' | 'interactive' | 'validation';

export const EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX = 'domain:';

/**
 * Per-run local Skills source override for comparison / eval isolation.
 * Targets an isolated local read-only checkout/worktree path and/or local git ref
 * without mutating the shared node-wide `METAMASK_SKILLS_DIR` checkout.
 */
export interface SkillsSourceOverride {
  /** Absolute local filesystem path to a read-only Skills checkout or worktree. */
  path?: string;
  /** Safe local git ref (branch, tag, or commit SHA). */
  ref?: string;
}

/**
 * Portable resolved provenance for a per-run Skills source override.
 * Raw local filesystem paths never belong in portable records.
 */
export interface SkillsSourceOverrideProvenance {
  mode: 'path' | 'ref';
  requestedRef?: string;
  /** Exact 40-char git commit SHA resolved for the override. */
  resolvedSha: string;
  /** True when a path-mode checkout had uncommitted changes. */
  dirty: boolean;
  /** SHA-256 hex digest of the resolved override revision + tree/status identity. */
  digest: string;
}

/** Gateway-owned run record carrying both portable provenance and the validated local path. */
export interface RunSkillsSourceOverride extends SkillsSourceOverrideProvenance {
  /** Canonical local path used by write-task and prepare on the execution host. */
  resolvedPath: string;
}

const SKILLS_OVERRIDE_PATH_RE = /^\/[A-Za-z0-9._/@:+-]+$/;
const SKILLS_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const FORBIDDEN_SKILLS_EXACT_ROOTS = new Set([
  '/',
  '/Users',
  '/Volumes',
  '/home',
  '/opt',
  '/private',
  '/private/tmp',
  '/private/var',
  '/private/var/folders',
  '/private/var/tmp',
  '/tmp',
  '/var',
  '/var/folders',
  '/var/tmp',
]);
const FORBIDDEN_SKILLS_TREE_PREFIXES = [
  '/Applications',
  '/Library',
  '/System',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/private/etc',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/usr',
] as const;
const ALLOWED_VAR_TEMP_PREFIXES = [
  '/var/tmp/',
  '/var/folders/',
  '/private/var/tmp/',
  '/private/var/folders/',
] as const;

/** Fail-closed validation for local Skills checkout/worktree paths (blocks shell injection, traversal, and forbidden system trees). */
export function isValidSkillsOverridePath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  if (!SKILLS_OVERRIDE_PATH_RE.test(value)) return false;
  if (value.includes('//')) return false;
  const trimmed = value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  if (FORBIDDEN_SKILLS_EXACT_ROOTS.has(trimmed)) return false;
  const segments = trimmed.split('/').slice(1);
  if (segments.length === 0) return false;
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    return false;
  if (
    FORBIDDEN_SKILLS_TREE_PREFIXES.some(
      (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix}/`),
    )
  )
    return false;
  if (trimmed.startsWith('/var/') || trimmed.startsWith('/private/var/')) {
    if (!ALLOWED_VAR_TEMP_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return false;
  }
  if (
    trimmed.startsWith('/private/') &&
    !trimmed.startsWith('/private/tmp/') &&
    !trimmed.startsWith('/private/var/tmp/') &&
    !trimmed.startsWith('/private/var/folders/')
  ) {
    return false;
  }
  return true;
}

/** Fail-closed validation for local git refs (blocks option injection, traversal, and shell metacharacters). */
export function isValidSkillsRef(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!SKILLS_REF_RE.test(value)) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false;
  if (value.endsWith('/') || value.endsWith('.')) return false;
  if (value.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))) return false;
  return true;
}

/** Normalize and fail-closed validate `skillsSourceOverride` / `skillsRef` inputs. */
export function normalizeSkillsSourceOverrideInput(input: {
  skillsSourceOverride?: unknown;
  skillsRef?: unknown;
}): SkillsSourceOverride | undefined {
  const { skillsSourceOverride, skillsRef } = input;
  if (skillsSourceOverride === undefined && skillsRef === undefined) return undefined;

  let rawPath: string | undefined;
  let rawRef: string | undefined;

  if (skillsSourceOverride !== undefined) {
    if (typeof skillsSourceOverride === 'string') {
      rawPath = skillsSourceOverride;
    } else if (
      skillsSourceOverride !== null &&
      typeof skillsSourceOverride === 'object' &&
      !Array.isArray(skillsSourceOverride)
    ) {
      const record = skillsSourceOverride as Record<string, unknown>;
      const extraKeys = Object.keys(record).filter((key) => key !== 'path' && key !== 'ref');
      if (extraKeys.length > 0) {
        throw new Error(
          `skillsSourceOverride contains unsupported field(s): ${extraKeys.join(', ')}.`,
        );
      }
      if (record.path !== undefined) {
        if (typeof record.path !== 'string') {
          throw new Error('skillsSourceOverride.path must be a non-empty absolute local path.');
        }
        rawPath = record.path;
      }
      if (record.ref !== undefined) {
        if (typeof record.ref !== 'string') {
          throw new Error('skillsSourceOverride.ref must be a non-empty git ref string.');
        }
        rawRef = record.ref;
      }
    } else {
      throw new Error('skillsSourceOverride must be an absolute local path or { path?, ref? }.');
    }
  }

  if (skillsRef !== undefined) {
    if (typeof skillsRef !== 'string') {
      throw new Error('skillsRef must be a non-empty git ref string.');
    }
    if (rawRef !== undefined && rawRef !== skillsRef) {
      throw new Error(
        `Conflicting Skills refs: skillsSourceOverride.ref (${rawRef}) differs from skillsRef (${skillsRef}).`,
      );
    }
    rawRef = skillsRef;
  }

  if (rawPath === undefined && rawRef === undefined) {
    throw new Error('skillsSourceOverride requires a local path, a local ref, or both.');
  }

  if (rawPath !== undefined && !isValidSkillsOverridePath(rawPath)) {
    throw new Error(
      `Invalid skillsSourceOverride path "${rawPath}": must be a safe absolute local directory path without traversal or shell metacharacters.`,
    );
  }

  if (rawRef !== undefined && !isValidSkillsRef(rawRef)) {
    throw new Error(
      `Invalid skillsRef "${rawRef}": must be a safe git branch, tag, or commit ref without leading dashes or shell metacharacters.`,
    );
  }

  return {
    ...(rawPath !== undefined ? { path: rawPath } : {}),
    ...(rawRef !== undefined ? { ref: rawRef } : {}),
  };
}

/** Portable wire guard for Skills override provenance (never allows local paths). */
export function isSkillsSourceOverrideProvenance(
  value: unknown,
): value is SkillsSourceOverrideProvenance {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if ('resolvedPath' in record && record.resolvedPath !== undefined) return false;
  if (record.mode !== 'path' && record.mode !== 'ref') return false;
  if (
    record.requestedRef !== undefined &&
    (typeof record.requestedRef !== 'string' || !isValidSkillsRef(record.requestedRef))
  )
    return false;
  if (typeof record.resolvedSha !== 'string' || !HEX_SHA1_RE.test(record.resolvedSha)) return false;
  if (typeof record.dirty !== 'boolean') return false;
  if (typeof record.digest !== 'string' || !HEX_SHA256_RE.test(record.digest)) return false;
  return true;
}

/** Strip host-local path before embedding Skills override provenance in portable records. */
export function toPortableSkillsSourceOverride(
  override: SkillsSourceOverrideProvenance & { resolvedPath?: string },
): SkillsSourceOverrideProvenance {
  return {
    mode: override.mode,
    ...(override.requestedRef !== undefined ? { requestedRef: override.requestedRef } : {}),
    resolvedSha: override.resolvedSha,
    dirty: override.dirty,
    digest: override.digest,
  };
}

export type ConfiguredExecutionTemplateSourceKind = 'workspace' | 'user' | 'package' | 'fallback';

export type ExecutionTemplateSourceRoot =
  | { projectPath: string; env?: never; sourceId?: never; entry?: never }
  | { env: string; projectPath?: never; sourceId?: never; entry?: never }
  | { sourceId: string; entry: string; projectPath?: never; env?: never };

export interface ConfiguredExecutionTemplateSource {
  id: string;
  kind: ConfiguredExecutionTemplateSourceKind;
  root: ExecutionTemplateSourceRoot;
  subpath?: string;
  domains?: string[];
}

export interface ExecutionTemplateDefaultMatch {
  flow?: string;
  platform?: string;
  /** Run mode of the dispatched run — templates declare none. */
  runMode?: ExecutionTemplateRunMode;
  domain?: string;
}

export interface ExecutionTemplateDefault {
  when: ExecutionTemplateDefaultMatch;
  templateId: string;
}

/**
 * Task-root file that holds the execution checklist. The task writer renders the
 * selected execution template into it verbatim; `TASK.md` is the task document
 * (ticket, acceptance criteria, pointers) and is never enumerated for steps.
 */
export const EXECUTION_CHECKLIST_DOCUMENT = 'CHECKLIST.md';

export interface ProjectExecutionTemplatesConfig {
  sources?: ConfiguredExecutionTemplateSource[];
  defaults?: ExecutionTemplateDefault[];
}

/**
 * Machine-portable identity of the Markdown selected before execution.
 * Absolute source paths and environment values intentionally do not belong here.
 */
export interface ExecutionTemplateReference {
  /** Opt in to a text-only debrief after the accepted worker attempt releases its slot. */
  postRunDebrief?: boolean;
  /** Optional relative `.md` debrief prompt override path confined to the project pack. */
  debriefPromptFile?: string;
  /** When true, still ask the debrief prompt on clean runs (zero checklist observations). */
  debriefAskOnClean?: boolean;
  /** Explicit first child unit; only PR-completion templates may declare it. */
  firstSubtask?: 'derive-acceptance';
  id: string;
  sourceId: string;
  flow: string;
  platforms: string[];
  labels: string[];
  relativePath: string;
  sourceRevision?: string;
  /** True when the selected source checkout had uncommitted changes. */
  sourceDirty?: boolean;
  /** Present only when explicitly declared by template frontmatter. */
  version?: string;
  /** SHA-256 of the source Markdown before rendering. */
  sha256: string;
  /** SHA-256 of the exact rendered Markdown copied into the task. */
  renderedSha256?: string;
  /** Resolved per-run local Skills source override provenance when active. */
  skillsSourceOverride?: SkillsSourceOverrideProvenance;
}

export type ExecutionTemplateSourceKind =
  | 'custom'
  | 'project'
  | 'workspace'
  | 'user'
  | 'package'
  | 'fallback';

export interface ExecutionTemplateCatalogOption extends ExecutionTemplateReference {
  title: string;
  /** Short guidance explaining when an operator should select this template. */
  description?: string;
  sourceKind: ExecutionTemplateSourceKind;
  /**
   * Source-level domain gate copied from the catalog source. Absent or empty
   * means the source participates for every domain. Clients that filter a
   * full catalog locally use this together with `labels`.
   */
  sourceDomains?: string[];
  /** Present on unfiltered catalogs when a higher-precedence source claimed this id. */
  shadowedBy?: string;
}

export interface UnavailableExecutionTemplateSource {
  id: string;
  reason: 'missing-environment' | 'missing-root' | 'invalid-root';
}

/**
 * A configured source that resolved fine but sat out this query because it is
 * restricted to domains the caller did not request. Distinct from
 * `unavailableSources` (root-resolution failures): these sources exist and
 * would participate for one of the listed domains.
 */
export interface DomainRestrictedExecutionTemplateSource {
  id: string;
  reason: 'domain-restricted';
  /** Requesting any of these domains makes the source participate. */
  domains: string[];
}

export interface ExecutionTemplateOptions {
  configured: true;
  options: ExecutionTemplateCatalogOption[];
  availableDomains: string[];
  selectedId?: string;
  selectionReason?: string;
  unavailableSources: UnavailableExecutionTemplateSource[];
  /** Sources dropped by the domain gate for this query — never silently hidden. */
  filteredSources: DomainRestrictedExecutionTemplateSource[];
  /** Configured selection defaults from the project pack, when any exist. */
  defaults?: ExecutionTemplateDefault[];
}

export function isPortableRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.startsWith('\\\\') &&
    !/^[A-Za-z]:[\\/]/.test(value) &&
    !value.split(/[\\/]/).includes('..')
  );
}

const isOptionalText = (value: unknown) => value == null || typeof value === 'string';

export function isExecutionTemplateReference(value: unknown): value is ExecutionTemplateReference {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.sourceId === 'string' &&
    value.sourceId.length > 0 &&
    typeof value.flow === 'string' &&
    value.flow.length > 0 &&
    // Records persisted before templates lost their run mode still carry
    // `runMode`; it is read tolerantly and never required.
    Array.isArray(value.platforms) &&
    value.platforms.every((item) => typeof item === 'string') &&
    Array.isArray(value.labels) &&
    value.labels.every((item) => typeof item === 'string') &&
    isPortableRelativePath(value.relativePath) &&
    (value.sourceRevision == null ||
      (typeof value.sourceRevision === 'string' && /^[0-9a-f]{40}$/i.test(value.sourceRevision))) &&
    (value.sourceDirty == null || typeof value.sourceDirty === 'boolean') &&
    isOptionalText(value.version) &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(value.sha256) &&
    (value.renderedSha256 == null ||
      (typeof value.renderedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(value.renderedSha256))) &&
    (value.skillsSourceOverride == null ||
      isSkillsSourceOverrideProvenance(value.skillsSourceOverride))
  );
}
