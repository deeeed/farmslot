// onboarding/pack-compare.ts: compare the installed base, the local copy and the new pack content.
// Pure: callers read the files.
import { isDeepStrictEqual } from 'node:util';

import type { ProjectPlanFileChange } from '@farmslot/protocol';

/** File bytes, or `symlink:<target>` as `listPackOwnedEntries` encodes a link. */
export type PackContent = Buffer | string;
export type PackTree = ReadonlyMap<string, PackContent>;

export type Verdict = 'same' | 'take-upstream' | 'keep-local' | 'conflict';

/**
 * The three-way rule for one file or one setting. `undefined` means absent. Without a base any
 * difference is a conflict: a pack change, a local edit and a local deletion look the same.
 */
export function compareThreeWay<T>(
  base: { value: T | undefined } | undefined,
  local: T | undefined,
  upstream: T | undefined,
  equal: (a: T, b: T) => boolean,
): Verdict {
  const same = (a: T | undefined, b: T | undefined) =>
    a === undefined || b === undefined ? a === b : equal(a, b);
  if (same(local, upstream)) return 'same';
  if (!base) return 'conflict';
  if (same(local, base.value)) return 'take-upstream';
  return same(upstream, base.value) ? 'keep-local' : 'conflict';
}

export function sameContent(a: PackContent, b: PackContent): boolean {
  return typeof a === 'string' || typeof b === 'string' ? a === b : a.equals(b);
}

type Json = Record<string, unknown>;

export const isJsonObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `project.json` keys Command Center and the operator set on the installed copy. They are compared
 * one level down, and a pack sync that lets the pack win everywhere else still keeps them.
 */
export const OPERATOR_SETTINGS = ['defaults', 'auto_recovery', 'backlog'] as const;

export interface JsonMerge {
  value: Json;
  /** Dotted keys whose local value stays. */
  kept: string[];
  /** Dotted keys both sides changed. Upstream wins them in `value` unless they are kept. */
  conflicts: string[];
}

/** An older install has no base: a setting it has is then the operator's, one it lacks is new. */
function compareUnknownSetting(mine: unknown, theirs: unknown): Verdict {
  if (isDeepStrictEqual(mine, theirs)) return 'same';
  return mine === undefined ? 'take-upstream' : 'keep-local';
}

/**
 * Merge an installed `project.json` with the pack's, by top-level key. `overwrite` lets upstream win
 * a conflict; operator settings then still keep the local value unless `overwriteSettings`.
 */
export function mergeProjectJson(
  base: Json | undefined,
  local: Json,
  upstream: Json,
  policy: { overwrite: boolean; overwriteSettings: boolean },
): JsonMerge {
  const kept: string[] = [];
  const conflicts: string[] = [];
  const mergeLevel = (
    from: { base: Json | undefined; local: Json; upstream: Json },
    prefix: string,
    settings: boolean,
  ): Json => {
    const merged: Json = {};
    for (const key of new Set([...Object.keys(from.upstream), ...Object.keys(from.local)])) {
      const [was, mine, theirs] = [from.base?.[key], from.local[key], from.upstream[key]];
      const name = `${prefix}${key}`;
      const isSettings = !prefix && OPERATOR_SETTINGS.some((setting) => setting === key);
      if (isSettings && isJsonObject(mine) && (theirs === undefined || isJsonObject(theirs))) {
        const level = {
          base: from.base && (isJsonObject(was) ? was : {}),
          local: mine,
          upstream: theirs ?? {},
        };
        const value = mergeLevel(level, `${name}.`, true);
        if (Object.keys(value).length > 0 || theirs !== undefined) merged[key] = value;
        continue;
      }
      const ours = settings || isSettings;
      const verdict =
        ours && !from.base
          ? compareUnknownSetting(mine, theirs)
          : compareThreeWay(from.base && { value: was }, mine, theirs, isDeepStrictEqual);
      if (verdict === 'conflict') {
        conflicts.push(name);
        if (policy.overwrite && ours && !policy.overwriteSettings) kept.push(name);
      } else if (verdict === 'keep-local') kept.push(name);
      const value = kept.includes(name) ? mine : theirs;
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  };
  const value = mergeLevel({ base, local, upstream }, '', false);
  return { value, kept, conflicts };
}

export interface ComparedFile {
  rel: string;
  change: ProjectPlanFileChange;
  keys?: string[];
}

export interface TreeComparison {
  files: ComparedFile[];
  /** Local files that stay, by project-relative path. */
  keep: string[];
  /** Pack files the operator deleted, which stay deleted. */
  drop: string[];
}

/** Compare every file except `project.json`, which merges by key. */
export function compareTrees(
  base: PackTree | undefined,
  local: PackTree,
  upstream: PackTree,
  overwrite: (rel: string) => boolean,
): TreeComparison {
  const result: TreeComparison = { files: [], keep: [], drop: [] };
  const upstreamParents = new Set([...upstream.keys()].flatMap(parentPaths));
  const rels = new Set([...(base?.keys() ?? []), ...local.keys(), ...upstream.keys()]);
  rels.delete('project.json');
  for (const rel of [...rels].sort()) {
    const [mine, theirs] = [local.get(rel), upstream.get(rel)];
    let verdict = compareThreeWay(base && { value: base.get(rel) }, mine, theirs, sameContent);
    // The pack now ships a file where this path needs a directory, or the reverse.
    const collides =
      theirs === undefined &&
      (upstreamParents.has(rel) || parentPaths(rel).some((parent) => upstream.has(parent)));
    if (verdict === 'keep-local' && mine !== undefined && collides) verdict = 'conflict';
    if (verdict === 'same') continue;
    if (verdict === 'take-upstream') {
      const change = theirs === undefined ? 'delete' : mine === undefined ? 'add' : 'edit';
      result.files.push({ rel, change });
      continue;
    }
    result.files.push({ rel, change: verdict });
    if (verdict === 'conflict' && overwrite(rel)) continue;
    (mine === undefined ? result.drop : result.keep).push(rel);
  }
  return result;
}

function parentPaths(rel: string): string[] {
  const parts = rel.split('/');
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
}
