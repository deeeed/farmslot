import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { rebindRecipeLibraryPath } from '@farmslot/recipe-runner';
import { currentProjectSources, withSourceEnvironment } from '@farmslot/slot-config';

import { getNode } from '../fleet/machine-registry.js';

import type { ProjectVars, RawProjectJson, SlotVars } from './config.js';
import { isLocal } from './exec.js';
import { expandTemplate } from './hooks.js';
import { shellExpressionForRemotePath } from './remote-paths.js';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNRESOLVED_PLACEHOLDER_RE = /\{\{[^{}\n]+\}\}/;

/** What limits a trial worker's recipe libraries. */
export const LIBRARY_ENV = [
  'RECIPE_LIBRARY_PATH',
  'RECIPE_LIBRARY_SELECTION',
  'MM_HARNESS_LIBRARIES',
];

export interface LibraryEnv {
  /** Libraries a bound task pinned, by name: its RECIPE_LIBRARY_PATH entries resolve to them. */
  taskLibraries?: ReadonlyMap<string, string>;
  /** An eval trial's library selection: RECIPE_LIBRARY_PATH holds these libraries and no other. */
  selectedLibraries?: SelectedRecipeLibraries;
}

export interface ProjectCommandEnvOptions extends LibraryEnv {
  domain?: string;
  /** Slot-aware expansion for domain values only. Base values remain literal. */
  expandDomainValue?: (value: string) => string;
  /** Frozen launch bindings replace project values before placeholder validation. */
  overrides?: Record<string, string>;
}

export interface SelectedRecipeLibraries {
  /** Empty when the trial runs without recipes. */
  names: readonly string[];
  /** Every library the trial's task bound, by the name its binding records. */
  bound: ReadonlyMap<string, string>;
}

/** RECIPE_LIBRARY_PATH entries with the name recipe-runner gives each: a bare path's is its last part. */
export function recipeLibraryPathEntries(
  value: string | undefined,
): Array<{ name: string; entry: string }> {
  return (value ?? '')
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf('=');
      const name = separator < 0 ? path.posix.basename(entry) : entry.slice(0, separator).trim();
      return { name, entry };
    });
}

/**
 * The project's selected entries, bound to the task's copies, then the libraries the task bound
 * that the project's path does not name, such as the provider's bundled one. Task initialization
 * bound nothing outside the selection.
 */
function selectedLibraryPath(
  value: string | undefined,
  { names, bound }: SelectedRecipeLibraries,
): string {
  const entries = recipeLibraryPathEntries(value).filter(({ name }) => names.includes(name));
  const listed = new Set(entries.map(({ name }) => name));
  return [
    ...entries.map(({ name, entry }) => (bound.has(name) ? `${name}=${bound.get(name)}` : entry)),
    ...[...bound].filter(([name]) => !listed.has(name)).map(([name, root]) => `${name}=${root}`),
  ].join(':');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveProjectCommandEnv(
  projectJson: RawProjectJson,
  options: ProjectCommandEnvOptions = {},
): {
  unset: string[];
  set: Record<string, string>;
} {
  const raw = projectJson.command_env;
  const finish = (unset: string[], set: Record<string, string>) => {
    const libraries = set.RECIPE_LIBRARY_PATH;
    // A no-recipe baseline: neither the project's values nor inherited ones reach the worker.
    if (options.selectedLibraries?.names.length === 0) {
      const kept = Object.entries(set).filter(([name]) => !LIBRARY_ENV.includes(name));
      return {
        unset: [...new Set([...unset, ...LIBRARY_ENV])],
        set: { ...Object.fromEntries(kept), ...options.overrides },
      };
    }
    const pinned: Record<string, string> = options.selectedLibraries
      ? {
          RECIPE_LIBRARY_PATH: selectedLibraryPath(libraries, options.selectedLibraries),
          // Unbound commands read the project's declarations, which the path does not limit.
          RECIPE_LIBRARY_SELECTION: options.selectedLibraries.names.join(','),
          // Unset, the harness loads every library it bundles, whatever the path names.
          MM_HARNESS_LIBRARIES: options.selectedLibraries.names.join(','),
        }
      : libraries !== undefined && options.taskLibraries?.size
        ? { RECIPE_LIBRARY_PATH: rebindRecipeLibraryPath(libraries, options.taskLibraries) }
        : {};
    return {
      unset: unset.filter(
        (name) => !Object.hasOwn(pinned, name) && !Object.hasOwn(options.overrides ?? {}, name),
      ),
      set: { ...set, ...pinned, ...options.overrides },
    };
  };
  if (!raw || typeof raw !== 'object') return finish([], {});
  const rawUnset = Array.isArray(raw.unset) ? raw.unset : [];
  const unset = rawUnset.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
  const rawSet = raw.set && typeof raw.set === 'object' && !Array.isArray(raw.set) ? raw.set : {};
  const set = Object.fromEntries(
    Object.entries(rawSet).map(([key, value]) => [key.trim(), String(value)]),
  );
  const domainMutation = options.domain ? raw.domains?.[options.domain] : undefined;
  if (!domainMutation) return finish(unset, set);

  const mergedUnset = new Set(unset);
  const mergedSet = { ...set };
  for (const rawName of domainMutation.unset ?? []) {
    const name = String(rawName).trim();
    if (!name) continue;
    delete mergedSet[name];
    mergedUnset.add(name);
  }
  for (const [rawName, rawValue] of Object.entries(domainMutation.set ?? {})) {
    const name = rawName.trim();
    if (Object.hasOwn(options.overrides ?? {}, name)) continue;
    const value = options.expandDomainValue
      ? options.expandDomainValue(String(rawValue))
      : String(rawValue);
    if (UNRESOLVED_PLACEHOLDER_RE.test(value)) {
      throw new Error(
        `project command_env.domains.${options.domain}.set.${name} contains an unresolved placeholder`,
      );
    }
    mergedUnset.delete(name);
    mergedSet[name] = value;
  }
  return finish([...mergedUnset], mergedSet);
}

/**
 * Puts the machine's pinned harness first on PATH, so a bare `mm-harness` is MM_HARNESS_BIN and not
 * a global install. Checked in the shell, on the machine that has the file. A directory that holds
 * anything else is skipped: it could replace the project's own tools. Native workers do the same
 * in packages/agent-runtime/scripts/native-worker-env.cjs.
 */
export const PINNED_HARNESS_PATH =
  '{ [ ! -f "$MM_HARNESS_BIN" ] || [ ! -x "$MM_HARNESS_BIN" ] || [ "$(/bin/ls "${MM_HARNESS_BIN%/*}")" != mm-harness ] || export PATH="${MM_HARNESS_BIN%/*}:$PATH"; }';

export function buildProjectCommandEnvPrefix(
  projectJson: RawProjectJson,
  options: ProjectCommandEnvOptions = {},
): string {
  const { unset, set } = resolveProjectCommandEnv(projectJson, options);
  const invalidNames = [...unset, ...Object.keys(set)].filter((name) => !ENV_NAME_RE.test(name));
  if (invalidNames.length > 0) {
    throw new Error(
      `project command_env contains invalid variable name(s): ${invalidNames.join(', ')}`,
    );
  }

  const parts: string[] = [];
  if (unset.length > 0) parts.push(`unset ${unset.join(' ')}`);
  for (const [name, value] of Object.entries(set)) {
    parts.push(`export ${name}=${shellQuote(value)}`);
  }
  return parts.join(' && ');
}

export function applyProjectCommandEnv(
  projectJson: RawProjectJson,
  command: string,
  options: ProjectCommandEnvOptions = {},
): string {
  const prefix = buildProjectCommandEnvPrefix(projectJson, options);
  return prefix ? `${prefix} && ${command}` : command;
}

/**
 * `export` prefix for a machine's pool `env`. Applied to every shell Farmslot
 * runs on that machine (runner launches, prepare hooks, recipe runs) so a
 * machine-specific tool location reaches the worker the same way on a local
 * and an SSH slot. Names were validated when the pool loaded.
 */
export function buildMachineEnvPrefix(machineEnv: Record<string, string> | undefined): string {
  return Object.entries(machineEnv ?? {})
    .map(
      ([name, value]) =>
        `export ${name}=${['FARMSLOT_HOME', 'FARMSLOT_POOL_DIR', 'FARMSLOT_PROJECTS_DIR'].includes(name) ? shellExpressionForRemotePath(value) : shellQuote(value)}`,
    )
    .join(' && ');
}

/**
 * Pool `*_PACKAGE_ROOT` names a locked execution must not inherit: its verified source lock
 * selects the provider, never a machine checkout. Legacy executions keep every pool value.
 */
function lockedPackageRoots(machineEnv: Record<string, string> | undefined): string[] {
  if (!currentProjectSources()) return [];
  return Object.keys(machineEnv ?? {}).filter((name) => name.endsWith('_PACKAGE_ROOT'));
}

/**
 * Pool `env` plus GW_URL for a remote node: the URL that node itself uses to
 * reach this gateway, so `farmslot` run from a slot targets the dispatching
 * gateway instead of the machine's operator profile (which may name a tunnel
 * that only exists elsewhere). Pool values win. No credential is added.
 */
export function machineShellEnv(vars: {
  machine?: string;
  host?: string;
  machineEnv?: Record<string, string>;
}): Record<string, string> {
  const machineEnv = { ...vars.machineEnv };
  for (const name of lockedPackageRoots(machineEnv)) delete machineEnv[name];
  if (!vars.machine || !vars.host) return machineEnv;
  const gatewayUrl =
    vars.machine && vars.host && !isLocal(vars.host, vars.machine)
      ? getNode(vars.machine)?.gatewayUrl
      : undefined;
  const local = !vars.machine || !vars.host || isLocal(vars.host, vars.machine);
  const report = vars.machine ? getNode(vars.machine)?.farmPaths : undefined;
  const paths = report ?? (local ? currentFarmPaths('gateway') : undefined);
  const roots: Record<string, string> =
    paths?.layout === 2
      ? {
          FARMSLOT_HOME: paths.home,
          FARMSLOT_CONFIG_DIR: paths.config,
          FARMSLOT_POOL_DIR: paths.pool,
          FARMSLOT_PROJECTS_DIR: paths.projects,
          FARMSLOT_RUNS_DIR: paths.state.runs,
          FARMSLOT_NATIVE_STATE_DIR: paths.state.nativeSessions,
          FARMSLOT_LOG_DIR: paths.state.logs,
          FARMSLOT_CLI: path.posix.join(paths.code.bin, 'farmslot'),
        }
      : {};
  // Legacy commands inherit their machine's environment and pool overrides.
  // Only layout 2 replaces those roots with the selected instance's paths.
  return {
    ...(gatewayUrl ? { GW_URL: gatewayUrl } : {}),
    ...machineEnv,
    ...roots,
  };
}

/** `&&`-joined so a guard before the command (for example `cd repo &&`) still gates it. */
export function withMachineEnv(
  command: string,
  vars: { machine?: string; host?: string; machineEnv?: Record<string, string> },
): string {
  const unset = lockedPackageRoots(vars.machineEnv);
  const environment = machineShellEnv(vars);
  const prefix = [
    ...(unset.length ? [`unset ${unset.join(' ')}`] : []),
    buildMachineEnvPrefix(environment),
    ...(environment.MM_HARNESS_BIN ? [PINNED_HARNESS_PATH] : []),
  ]
    .filter(Boolean)
    .join(' && ');
  return prefix ? `${prefix} && ${command}` : command;
}

/** Slot/project expansion shared by launch and native transcript accounting. */
export function projectCommandEnvOptions(
  vars: SlotVars,
  projectVars?: ProjectVars,
  domain = vars.domain,
): ProjectCommandEnvOptions {
  return {
    ...(domain ? { domain } : {}),
    expandDomainValue: (value) =>
      expandTemplate(value, vars, projectVars, { domain: domain ?? '' }),
  };
}

/** Project/domain defaults first, then the selected node's pool environment. */
export function withProjectMachineEnv(
  command: string,
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars?: ProjectVars,
  domain = vars.domain,
): string {
  return applyProjectCommandEnv(
    projectJson,
    withMachineEnv(withSourceEnvironment(command), {
      ...vars,
      machineEnv: { ...vars.machineEnv, FARMSLOT_MACHINE: vars.machine },
    }),
    projectCommandEnvOptions(vars, projectVars, domain),
  );
}
