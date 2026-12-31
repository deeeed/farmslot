// onboarding/pack.ts — project pack contract: validation, content hashing, and
// idempotency decisions for `farmslot project add` / `farmslot update`.
//
// A pack is a directory (local path or git clone) with a pack.json at its root
// and one or more project dirs in the standard projects/<name>/ layout.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  buildPackAutoUpdateStatus,
  evaluatePackAutoUpdateDoctorStatus,
  parsePackAutoUpdateConfig,
  parsePackAutoUpdateLine,
  type PersistedPackAutoUpdateRecord,
  validateProjectRecipeConfig,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  packAutoUpdateStatePaths,
  readPackAutoUpdateJson,
  resolvePackAutoUpdateStatusFile,
  resolvePackCheckoutDir,
} from '@farmslot/protocol/node/farmslot-home';
import {
  listPackOwnedEntries,
  packMachineNames,
  validatePackPortability,
} from '@farmslot/protocol/node/pack-portability';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';
import { parseProjectRequires } from '@farmslot/slot-config';

import { withoutUrlCredentials } from './pack-source.js';

export interface PackProject {
  /** Project dir inside the pack, e.g. "projects/example-app-farm". Basename = project name. */
  dir: string;
  /** Slot platform, e.g. "cli", "web". */
  platform: string;
  /** Default number of slots to create. */
  slots: number;
  /** Short name used in slot ids/sessions. Defaults to the project name without a -farm suffix. */
  short?: string;
  /** Product repo source to clone for each slot. Supports {{workspace}}. Overrides project.json repo_url. */
  repo_url?: string;
}

export interface PackHooks {
  /** Runs before product repos are cloned (e.g. seed a local fixture repo). */
  pre_add?: string;
  /** Runs after slots are created and validated. */
  post_add?: string;
  /** Runs on `farmslot update` when the pack content hash changed. */
  sync?: string;
  /** Pack smoke check; must exit 0 for `project add` to succeed. */
  smoke?: string;
  /** Runs when the gateway is idle to keep the pack and workspace current. */
  auto_update?: string;
}

export interface PackJson {
  name: string;
  description?: string;
  projects: PackProject[];
  hooks?: PackHooks;
  /** Printed after a successful add — operator next steps. */
  action_sheet?: string;
}

const HOOK_KEYS: ReadonlyArray<keyof PackHooks> = [
  'pre_add',
  'post_add',
  'sync',
  'smoke',
  'auto_update',
];

/** Structural validation of a parsed pack.json. Returns actionable errors; empty = valid. */
export function validatePackJson(pack: unknown): string[] {
  const errors: string[] = [];
  if (typeof pack !== 'object' || pack === null || Array.isArray(pack)) {
    return ['pack.json must be a JSON object'];
  }
  const p = pack as Record<string, unknown>;
  if (typeof p.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(p.name)) {
    errors.push(`'name' must be a lowercase kebab-case string`);
  }
  if (!Array.isArray(p.projects) || p.projects.length === 0) {
    errors.push(`'projects' must be a non-empty array`);
    return errors;
  }
  const projects: unknown[] = p.projects;
  projects.forEach((entry, i) => {
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`projects[${i}] must be an object`);
      return;
    }
    const proj = entry as Record<string, unknown>;
    // Single path segment under projects/ — never a traversal like projects/../..
    if (typeof proj.dir !== 'string' || !/^projects\/[a-z][a-z0-9-]*$/.test(proj.dir)) {
      errors.push(
        `projects[${i}]: 'dir' must be projects/<kebab-case-name> (got ${JSON.stringify(proj.dir)})`,
      );
    }
    if (typeof proj.platform !== 'string' || !/^[a-z][a-z0-9-]*$/.test(proj.platform as string)) {
      errors.push(`projects[${i}]: 'platform' must be a lowercase identifier`);
    }
    if (typeof proj.slots !== 'number' || !Number.isInteger(proj.slots) || proj.slots < 1) {
      errors.push(`projects[${i}]: 'slots' must be a positive integer`);
    }
    if (
      proj.short !== undefined &&
      (typeof proj.short !== 'string' || !/^[a-z][a-z0-9-]*$/.test(proj.short))
    ) {
      errors.push(`projects[${i}]: 'short' must be a lowercase kebab-case identifier`);
    }
    if (
      proj.repo_url !== undefined &&
      (typeof proj.repo_url !== 'string' || proj.repo_url.length === 0)
    ) {
      errors.push(`projects[${i}]: 'repo_url' must be a non-empty string`);
    }
  });
  if (p.hooks !== undefined) {
    if (typeof p.hooks !== 'object' || p.hooks === null) {
      errors.push(`'hooks' must be an object`);
    } else {
      for (const [key, value] of Object.entries(p.hooks)) {
        if (!HOOK_KEYS.includes(key as keyof PackHooks)) {
          errors.push(`hooks.${key}: unknown hook (expected one of ${HOOK_KEYS.join(', ')})`);
        } else if (typeof value !== 'string' || value.length === 0) {
          errors.push(`hooks.${key}: must be a non-empty shell command string`);
        }
      }
    }
  }
  if (p.action_sheet !== undefined && typeof p.action_sheet !== 'string') {
    errors.push(`'action_sheet' must be a string`);
  }
  return errors;
}

/** Validate the pack directory itself: pack.json parses, project dirs + project.json exist. */
export function validatePackDir(
  packDir: string,
  targetPoolDir = currentFarmPaths('gateway').pool,
): { pack: PackJson | null; errors: string[] } {
  const packJsonPath = join(packDir, 'pack.json');
  if (!existsSync(packJsonPath)) {
    return { pack: null, errors: [`no pack.json found at ${packJsonPath}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packJsonPath, 'utf-8'));
  } catch (err) {
    return {
      pack: null,
      errors: [`pack.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  const errors = [
    ...validatePackJson(parsed),
    ...validatePackPortability(packDir, '', packMachineNames(targetPoolDir)),
  ];
  if (errors.length > 0) return { pack: null, errors };
  const pack = parsed as PackJson;
  for (const proj of pack.projects) {
    const projDir = join(packDir, proj.dir);
    if (!existsSync(join(projDir, 'project.json'))) {
      errors.push(`${proj.dir}/project.json not found in pack`);
      continue;
    }
    const name = projectName(proj);
    let declared: { name?: string; recipe?: unknown; requires?: unknown };
    try {
      declared = JSON.parse(readFileSync(join(projDir, 'project.json'), 'utf-8')) as {
        name?: string;
        recipe?: unknown;
        requires?: unknown;
      };
    } catch (err) {
      errors.push(
        `${proj.dir}/project.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (declared.name !== name) {
      errors.push(
        `${proj.dir}/project.json: 'name' is ${JSON.stringify(declared.name)} but must match the dir name '${name}'`,
      );
    }
    if (declared.recipe !== undefined) {
      try {
        validateProjectRecipeConfig(declared.recipe);
      } catch (err) {
        errors.push(
          `${proj.dir}/project.json: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    for (const error of parseProjectRequires(declared.requires).errors) {
      errors.push(`${proj.dir}/project.json: ${error}`);
    }
    const setupScript = join(projDir, 'setup', `${proj.platform}.sh`);
    if (!existsSync(setupScript)) {
      errors.push(
        `${proj.dir}/setup/${proj.platform}.sh not found in pack (project add runs setup-slot.sh for every declared platform)`,
      );
    }
  }
  return errors.length > 0 ? { pack: null, errors } : { pack, errors: [] };
}

export function projectName(proj: PackProject): string {
  return proj.dir.split('/').filter(Boolean).pop() ?? '';
}

export function projectShortName(proj: PackProject): string {
  if (proj.short) return proj.short;
  const name = projectName(proj);
  return name.endsWith('-farm') ? name.slice(0, -'-farm'.length) : name;
}

/**
 * Deterministic content hash of a pack directory (path + bytes of every file,
 * sorted). Symlinks are hashed by their target path, not followed — packs must
 * be self-contained and link-following could escape the pack or loop.
 */
export function hashPackDir(packDir: string): string {
  const hash = createHash('sha256');
  const entries = listPackOwnedEntries(packDir);
  for (const entry of entries) {
    hash.update(entry.rel);
    hash.update('\0');
    hash.update(entry.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export type AddDecision = 'add' | 'noop' | 'repair';

/**
 * Idempotency decision for re-running `project add` on an already-registered pack:
 * unknown pack → add; same content hash → noop (verify only); changed hash → repair.
 */
export function decideAddAction(existingHash: string | undefined, newHash: string): AddDecision {
  if (existingHash === undefined) return 'add';
  return existingHash === newHash ? 'noop' : 'repair';
}

/** Expand onboarding template vars ({{workspace}}) in pack-declared strings. */
export function expandPackVars(text: string, vars: { workspace: string }): string {
  return text.replaceAll('{{workspace}}', literalReplacement(vars.workspace));
}

/** Build `farmslot doctor` checks for every registered pack declaring `hooks.auto_update`. */
export function packAutoUpdateDoctorChecks(
  workspaceRoot: string,
  packs: Record<string, { source: string }>,
  options: {
    stateFile?: string;
    configFile?: string;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
  } = {},
): Array<{ name: string; ok: boolean; warn?: boolean; detail?: string; hint?: string }> {
  const paths = packAutoUpdateStatePaths(options.env);
  const statePath = options.stateFile ?? paths.stateFile;
  const cfgPath =
    options.configFile ??
    (existsSync(paths.configFile) ? paths.configFile : paths.legacyConfigFile);
  const config = parsePackAutoUpdateConfig(readPackAutoUpdateJson<unknown>(cfgPath));
  const stored =
    readPackAutoUpdateJson<{
      active?: { pack?: string } | null;
      packs?: Record<string, Partial<PersistedPackAutoUpdateRecord>>;
    }>(statePath) ?? {};
  const enabledPacks = Object.entries(packs).filter(([, packState]) => {
    const hook = readPackAutoUpdateJson<{ hooks?: { auto_update?: unknown } }>(
      join(resolvePackCheckoutDir(workspaceRoot, packState.source), 'pack.json'),
    )?.hooks?.auto_update;
    return typeof hook === 'string' && hook.trim().length > 0;
  });
  const sharedLog = resolve(workspaceRoot, 'logs', 'auto-update.log');
  return enabledPacks.map(([name]) => {
    const saved = stored.packs?.[name];
    const otherLogs = Object.entries(stored.packs ?? {})
      .filter(([o]) => o !== name)
      .map(([, rec]) => (rec?.log ? resolve(rec.log) : null));
    const savedLog = saved?.log ? resolve(saved.log) : null;
    const sibPath = resolvePackAutoUpdateStatusFile(workspaceRoot, saved?.log, {
      allowWorkspaceFallback: enabledPacks.length === 1 && !otherLogs.includes(sharedLog),
      sharedWithOtherPack: Boolean(savedLog && otherLogs.includes(savedLog)),
    });
    const rawSib = sibPath && existsSync(sibPath) ? readFileSync(sibPath, 'utf-8') : null;
    const status = buildPackAutoUpdateStatus(
      name,
      saved,
      rawSib ? parsePackAutoUpdateLine(rawSib) : null,
      stored.active?.pack === name,
      config.enabled,
      config.interval_hours,
      null,
    );
    return {
      name: `${name} auto-update`,
      ...evaluatePackAutoUpdateDoctorStatus(status, options.nowMs),
    };
  });
}

/** Build the complete `Packs` section checks for `farmslot doctor`. */
export function packDoctorChecks(
  workspaceRoot: string,
  projectsDir: string,
  packs: Record<string, { source: string; projects: string[]; slots: string[] }>,
  slotIds: ReadonlySet<string>,
): Array<{ name: string; ok: boolean; warn?: boolean; detail?: string; hint?: string }> {
  const checks: Array<{
    name: string;
    ok: boolean;
    warn?: boolean;
    detail?: string;
    hint?: string;
  }> = [];
  for (const [name, pack] of Object.entries(packs)) {
    const problems: string[] = [];
    for (const project of pack.projects) {
      if (!existsSync(join(projectsDir, project, 'project.json')))
        problems.push(`project '${project}' not registered`);
    }
    for (const slotId of pack.slots) {
      if (!slotIds.has(slotId)) problems.push(`slot '${slotId}' missing from pool`);
    }
    checks.push({
      name,
      ok: problems.length === 0,
      detail:
        problems.length === 0
          ? `${pack.projects.length} project(s), ${pack.slots.length} slot(s)`
          : problems.join('; '),
      hint:
        problems.length === 0
          ? undefined
          : `re-run: farmslot project add ${withoutUrlCredentials(pack.source)}`,
    });
  }
  checks.push(...packAutoUpdateDoctorChecks(workspaceRoot, packs));
  return checks;
}
