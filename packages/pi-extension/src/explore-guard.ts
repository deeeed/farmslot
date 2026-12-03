import fs from 'node:fs';
import path from 'node:path';

import type { PiExtensionAPI } from './pi-types.js';
import type { EnvRecord } from './profile.js';

export const EXPLORE_GUARD_ROOT_ENV = 'FARMSLOT_EXPLORE_ROOT' as const;
export const EXPLORE_GUARD_SCOPE_ENV = 'FARMSLOT_EXPLORE_SCOPE' as const;
export const EXPLORE_GUARD_MAX_TURNS_ENV = 'FARMSLOT_EXPLORE_MAX_TURNS' as const;

const GUARD_ALLOWED_TOOLS = new Set<string>(['read', 'grep', 'find', 'ls']);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = '\u202F';

function isInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = path.relative(rootRealPath, candidateRealPath);
  if (relative === '') return true;
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Mirrors Pi's `path-utils.ts` normalization (strip leading `@`, normalize
 * Unicode spaces) and macOS alternate-filename resolution so the path we
 * validate is the exact path Pi's read/grep/find/ls tools will open.
 */
function normalizePiToolPath(raw: string): string {
  const withoutAt = raw.startsWith('@') ? raw.slice(1) : raw;
  return withoutAt.replace(UNICODE_SPACES, ' ');
}

function candidateReadVariants(resolvedPath: string): string[] {
  const variants = [resolvedPath];
  const amPm = resolvedPath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
  if (amPm !== resolvedPath) variants.push(amPm);
  const nfd = resolvedPath.normalize('NFD');
  if (nfd !== resolvedPath) variants.push(nfd);
  const curly = resolvedPath.replace(/'/g, '\u2019');
  if (curly !== resolvedPath) variants.push(curly);
  const nfdCurly = nfd.replace(/'/g, '\u2019');
  if (nfdCurly !== resolvedPath && !variants.includes(nfdCurly)) variants.push(nfdCurly);
  return variants;
}

export interface ValidatedExplorePath {
  ok: boolean;
  /** Canonical path to rewrite into `event.input` so Pi opens this exact validated path. */
  canonicalPath?: string;
}

export function validateAndResolveExplorePath(
  rootRealPath: string,
  scopeRealPath: string,
  rawTarget: unknown,
  toolName?: string,
): ValidatedExplorePath {
  if (rawTarget === undefined || rawTarget === null) {
    return { ok: true, canonicalPath: scopeRealPath };
  }
  if (typeof rawTarget !== 'string') return { ok: false };

  const trimmed = rawTarget.trim();
  if (trimmed === '') return { ok: true, canonicalPath: scopeRealPath };
  if (trimmed.includes('\0')) return { ok: false };

  const normalized = normalizePiToolPath(trimmed);
  if (normalized === '~' || normalized.startsWith('~/') || normalized.startsWith('~\\')) {
    return { ok: false };
  }

  const lexical = path.resolve(scopeRealPath, normalized);
  if (!isInsideRoot(rootRealPath, lexical)) return { ok: false };

  // Check exact path and (for `read`) Pi's macOS alternate-filename variants.
  const variants = toolName === 'read' ? candidateReadVariants(lexical) : [lexical];
  for (const variant of variants) {
    if (!isInsideRoot(rootRealPath, variant)) return { ok: false };
    try {
      const resolved = fs.realpathSync(variant);
      if (!isInsideRoot(rootRealPath, resolved)) return { ok: false };
      return { ok: true, canonicalPath: resolved };
    } catch {
      // Variant does not exist; try next variant.
    }
  }

  // Non-existent target: walk up to nearest existing ancestor and verify containment.
  let probe = path.dirname(lexical);
  while (probe !== path.dirname(probe)) {
    try {
      const resolvedParent = fs.realpathSync(probe);
      if (!isInsideRoot(rootRealPath, resolvedParent)) return { ok: false };
      return { ok: true, canonicalPath: lexical };
    } catch {
      probe = path.dirname(probe);
    }
  }
  return { ok: false };
}

export function isExploreTargetInsideRoot(
  rootRealPath: string,
  scopeRealPath: string,
  rawTarget: unknown,
  toolName?: string,
): boolean {
  return validateAndResolveExplorePath(rootRealPath, scopeRealPath, rawTarget, toolName).ok;
}

/**
 * In-process Pi guard extension loaded into `farmslot_explore` child processes
 * via `--no-extensions -e <dist/explore-guard.js>`.
 *
 * Enforces:
 * 1. Read-only tool allowlist and canonical workspace-root confinement BEFORE
 *    any tool touches the filesystem (`tool_call` gate, fail-closed), rewriting
 *    `path`/`file_path` in place to the validated canonical path so Pi opens
 *    that exact file without alternate-filename ambiguity.
 * 2. Hard turn cap BEFORE the next model request (`turn_end` + `ctx.abort()`).
 */
export function createExploreGuardExtension(
  env: EnvRecord = process.env,
): (pi: PiExtensionAPI) => void {
  return function exploreGuardExtension(pi: PiExtensionAPI): void {
    const rawRoot = env[EXPLORE_GUARD_ROOT_ENV]?.trim() ?? '';
    const rawScope = env[EXPLORE_GUARD_SCOPE_ENV]?.trim() || rawRoot;
    const rawMaxTurns = Number.parseInt(env[EXPLORE_GUARD_MAX_TURNS_ENV] ?? '', 10);
    const maxTurns = Number.isFinite(rawMaxTurns) && rawMaxTurns >= 1 ? rawMaxTurns : 4;

    let rootRealPath: string | null = null;
    let scopeRealPath: string | null = null;
    try {
      if (rawRoot) {
        rootRealPath = fs.realpathSync(path.resolve(rawRoot));
        const resolvedScope = fs.realpathSync(path.resolve(rawScope));
        if (isInsideRoot(rootRealPath, resolvedScope)) {
          scopeRealPath = resolvedScope;
        }
      }
    } catch {
      rootRealPath = null;
      scopeRealPath = null;
    }

    let completedTurns = 0;

    pi.on('tool_call', (event, ctx) => {
      if (!rootRealPath || !scopeRealPath) {
        return {
          block: true,
          reason: 'farmslot_explore guard misconfigured: valid FARMSLOT_EXPLORE_ROOT is required.',
          terminate: true,
        };
      }

      if (completedTurns >= maxTurns) {
        return {
          block: true,
          reason: `farmslot_explore reached maxTurns=${maxTurns}.`,
          terminate: true,
        };
      }

      if (!GUARD_ALLOWED_TOOLS.has(event.toolName)) {
        return {
          block: true,
          reason: `Tool "${event.toolName}" is disallowed inside read-only farmslot_explore.`,
          terminate: true,
        };
      }

      const effectiveScope = ctx.cwd
        ? (() => {
            try {
              const realCwd = fs.realpathSync(ctx.cwd);
              return isInsideRoot(rootRealPath, realCwd) ? realCwd : scopeRealPath;
            } catch {
              return scopeRealPath;
            }
          })()
        : scopeRealPath;

      for (const key of ['path', 'file_path']) {
        if (key in event.input) {
          const candidate = event.input[key];
          const validated = validateAndResolveExplorePath(
            rootRealPath,
            effectiveScope,
            candidate,
            event.toolName,
          );
          if (!validated.ok) {
            return {
              block: true,
              reason: `Path "${String(candidate)}" escapes workspace root (${rootRealPath}).`,
              terminate: true,
            };
          }
          // Rewrite to the validated canonical path so Pi opens this exact target.
          if (validated.canonicalPath && typeof candidate === 'string' && candidate.trim() !== '') {
            event.input[key] = validated.canonicalPath;
          }
        }
      }

      return undefined;
    });

    pi.on('turn_end', (_event, ctx) => {
      completedTurns += 1;
      if (completedTurns >= maxTurns) {
        ctx.abort?.();
        return { continue: false };
      }
      return undefined;
    });
  };
}

const defaultExploreGuard = createExploreGuardExtension();
export default defaultExploreGuard;
