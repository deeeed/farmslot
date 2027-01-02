// The trial-only recipe library selector: what `eval.trial.start` admits, what the task pinned of
// it, and the RECIPE_LIBRARY_PATH the trial's worker gets on every launch.
import path from 'node:path';

import {
  EVAL_NO_RECIPES_PROOF_REASON,
  type EvalPinnedRecipeLibrary,
  type EvalRecipeLibraryRecord,
  type EvalRecipeLibrarySource,
  type EvalTaskProfile,
  type EvalTrialStartParams,
  isRecord,
  libraryAppliesToDomain,
  type Run,
  selectsNoRecipes,
} from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import {
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
} from '../core/config.js';
import {
  LIBRARY_ENV,
  type ProjectCommandEnvOptions,
  projectCommandEnvOptions,
  recipeLibraryPathEntries,
  resolveProjectCommandEnv,
} from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';
import { workerShellPrefix } from '../runners/launch-command.js';
import { getRun, updateRun } from '../runs/store.js';
import {
  type BoundTaskLibraries,
  boundTaskLibraries,
  type SelectedTaskLibraries,
} from '../tasks/pinned-libraries.js';

import { sha256Text, stableJson } from './package-store.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

/** Packs list a domain's libraries here, the provider's bundled one first. */
const LIBRARY_LIST_ENV = 'MM_HARNESS_LIBRARIES';

const declarationDigest = (name: string, declaration: unknown) =>
  sha256Text(stableJson({ name, declaration }));

const refuse = (message: string): never => {
  throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} recipeLibraries ${message}`);
};

/** The requested names, empty for a no-recipe baseline; undefined without a selection. */
export function trialRecipeLibraryNames(params: EvalTrialStartParams): string[] | undefined {
  const value: unknown = params.recipeLibraries;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return refuse('must be an array of library names');
  const names = value.map((entry: unknown) =>
    typeof entry === 'string' && entry.trim()
      ? entry.trim()
      : refuse('entries must be non-empty strings'),
  );
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) refuse(`lists "${duplicate}" more than once`);
  return names;
}

/** A no-recipe proof trial could only end without output, so it is refused before a run exists. */
export function assertProofKeepsRecipes(
  params: EvalTrialStartParams,
  taskProfile: EvalTaskProfile,
): void {
  if (taskProfile === 'proof' && params.recipeLibraries?.length === 0)
    refuse(
      `[] needs a dev or fix-bug trial: ${EVAL_NO_RECIPES_PROOF_REASON}. Omit recipeLibraries to use every library of the domain, or name at least one`,
    );
}

function domainEnv(
  project: RawProjectJson,
  domain: string | undefined,
  name: string,
): string | undefined {
  const env = project.command_env;
  const overlay = domain ? env?.domains?.[domain] : undefined;
  if (overlay?.set?.[name] !== undefined) return String(overlay.set[name]);
  if (overlay?.unset?.includes(name) || env?.set?.[name] === undefined) return undefined;
  return String(env.set[name]);
}

function bundledLibraryName(
  project: RawProjectJson,
  domain: string | undefined,
): string | undefined {
  if (!project.recipe?.provider) return undefined;
  return harnessLibraryNames(project, domain)[0];
}

function harnessLibraryNames(project: RawProjectJson, domain: string | undefined): string[] {
  const names = domainEnv(project, domain, LIBRARY_LIST_ENV)?.split(',') ?? [];
  return names.map((name) => name.trim()).filter(Boolean);
}

/** Every library the project declares for a domain, read from its configuration only. */
export function declaredRecipeLibraries(
  project: RawProjectJson,
  domain: string | undefined,
): EvalRecipeLibrarySource[] {
  const sources = new Map<string, EvalRecipeLibrarySource>();
  const add = (source: Omit<EvalRecipeLibrarySource, 'declarationSha256'>, declaration: unknown) =>
    sources.set(source.name, {
      ...source,
      declarationSha256: declarationDigest(source.name, declaration),
    });
  for (const library of project.recipe?.libraries ?? [])
    if (libraryAppliesToDomain(library, domain))
      add(
        {
          name: library.name,
          kind: 'library',
          owner: library.owner,
          ...(library.revision ? { revision: library.revision } : {}),
        },
        library,
      );
  for (const { name, entry } of recipeLibraryPathEntries(
    domainEnv(project, domain, 'RECIPE_LIBRARY_PATH'),
  ))
    if (!sources.has(name)) add({ name, kind: 'path' }, entry);
  const provider = project.recipe?.provider;
  const bundled = bundledLibraryName(project, domain);
  if (provider && bundled && !sources.has(bundled))
    add(
      {
        name: bundled,
        kind: 'bundled',
        ...(provider.revision ? { revision: provider.revision } : {}),
      },
      provider,
    );
  return [...sources.values()];
}

/** Pool env is exported after the project's, so its values would replace the selection. */
function refusePoolLibraries(vars: Pick<SlotVars, 'machine' | 'machineEnv'>): void {
  const name = LIBRARY_ENV.find((entry) => vars.machineEnv?.[entry] !== undefined);
  if (name) refuse(`cannot apply on ${vars.machine}, whose pool env sets ${name}`);
}

/** The admitted selection as trial, package and run metadata; empty when the trial makes none. */
export async function resolveTrialRecipeLibraries(
  params: EvalTrialStartParams,
): Promise<EvalRecipeLibraryRecord> {
  const requested = trialRecipeLibraryNames(params);
  if (!requested) return {};
  const { projectJson } = await loadProjectVars(params.project);
  const slot = params.slotId ? await loadSlotVars(params.slotId) : undefined;
  if (slot) refusePoolLibraries(slot);
  if (!requested.length)
    return { recipeLibraries: { requested, resolved: [], harnessLibraries: '' } };
  const domain =
    resolveEffectiveDomain(params.domain, slot?.domain) ?? projectJson.default_domain ?? undefined;
  const declared = declaredRecipeLibraries(projectJson, domain);
  const scope = `project ${params.project}, domain ${domain ?? 'none'}`;
  const available = declared.map(({ name }) => name).join(', ') || 'none';
  const unknown = requested.filter((name) => !declared.some((source) => source.name === name));
  if (unknown.length)
    refuse(`names ${unknown.join(', ')}, not available for ${scope}; available: ${available}`);
  const bundled = bundledLibraryName(projectJson, domain);
  if (bundled && !requested.includes(bundled))
    refuse(`must include ${bundled}, which the recipe provider of ${scope} bundles`);
  const resolved = declared.filter(({ name }) => requested.includes(name));
  const ordered = [
    ...harnessLibraryNames(projectJson, domain),
    ...resolved.map(({ name }) => name),
  ];
  const harnessLibraries = [...new Set(ordered)]
    .filter((name) => requested.includes(name))
    .join(',');
  return { recipeLibraries: { requested, resolved, harnessLibraries } };
}

type TrialRun = Partial<Pick<Run, 'engineState' | 'taskFile'>> | null | undefined;

const boundLibraries = (run: TrialRun): BoundTaskLibraries | undefined =>
  run?.taskFile ? boundTaskLibraries(path.dirname(run.taskFile)) : undefined;

/**
 * Shift-left declaration equality check run during prepare's `<1s` readiness step (before
 * git/deps/preflight). Fails immediately when the slot's effective project configuration no
 * longer matches the recipe libraries admitted at trial start.
 */
export function assertTrialLibrariesDeclaredForSlot(
  run: Partial<Pick<Run, 'engineState' | 'domain'>> | null | undefined,
  vars: Pick<SlotVars, 'domain'>,
  projectJson: RawProjectJson,
): boolean {
  const selection = run?.engineState?.evalExperiment?.recipeLibraries;
  if (!selection || !selection.requested.length) return false;
  const domain =
    resolveEffectiveDomain(run.domain, vars.domain) ?? projectJson.default_domain ?? undefined;
  const declared = declaredRecipeLibraries(projectJson, domain);
  const declaredByName = new Map(declared.map((source) => [source.name, source]));
  const missing = selection.requested.filter((name) => !declaredByName.has(name));
  if (missing.length)
    throw new Error(
      `The node's project is missing recipe ${missing.length === 1 ? 'library' : 'libraries'} ${missing.join(', ')} required by the trial's selection (${selection.requested.join(', ')}) for domain ${domain ?? 'none'}.`,
    );
  const changed = selection.resolved.find(({ name, kind, declarationSha256 }) => {
    const current = declaredByName.get(name);
    return !current || current.kind !== kind || current.declarationSha256 !== declarationSha256;
  });
  if (changed)
    throw new Error(
      `The node's project declares recipe library ${changed.name} differently from the trial's start; update its project configuration or start a new trial.`,
    );
  return true;
}

/**
 * Refuse a task whose binding differs from the trial's selection. The trial's effective domain is
 * final only on its slot, and a node could resolve the project differently from the gateway.
 */
export function assertTrialLibrariesBound(run: TrialRun): void {
  const selection = run?.engineState?.evalExperiment?.recipeLibraries;
  if (!selection) return;
  const bound = boundLibraries(run);
  const names = bound?.libraries.map(({ name }) => name) ?? [];
  const missing = selection.resolved.filter(
    ({ name, kind }) => !names.includes(kind === 'bundled' ? (bound?.bundled ?? '') : name),
  );
  const extra = names.filter(
    (name) => name !== bound?.bundled && !selection.requested.includes(name),
  );
  const declared = new Set(
    bound?.declarations
      .filter(isRecord)
      .map((declaration) => declarationDigest(String(declaration.name), declaration)),
  );
  const changed = selection.resolved.find(
    ({ kind, declarationSha256 }) => kind === 'library' && !declared.has(declarationSha256),
  );
  if (missing.length || extra.length)
    throw new Error(
      `The task's recipe libraries differ from the trial's selection (${selection.requested.join(', ')}): bound ${names.join(', ') || 'none'}.`,
    );
  if (changed)
    throw new Error(
      `The node's project declares recipe library ${changed.name} differently from the trial's start; update its project configuration or start a new trial.`,
    );
}

/** Adds the pinned content to the run's start record, before its worker starts. */
export function recordPinnedTrialLibraries(run: Run): void {
  const { engineState } = getRun(run.id) ?? run;
  if (!run.taskFile || !engineState?.evalExperiment?.recipeLibraries) return;
  const pinned = withPinnedRecipeLibraries(engineState.evalExperiment, path.dirname(run.taskFile));
  updateRun(run.id, {
    engineState: { ...engineState, evalExperiment: { ...engineState.evalExperiment, ...pinned } },
  });
}

/** The selection with the content its task pinned, for the package. */
export function withPinnedRecipeLibraries(
  record: EvalRecipeLibraryRecord,
  taskDir: string,
): EvalRecipeLibraryRecord {
  if (!record.recipeLibraries) return {};
  // The task still binds the provider's bundled library for the host; the worker never gets it.
  if (selectsNoRecipes(record)) return { recipeLibraries: record.recipeLibraries };
  const pinned = boundTaskLibraries(taskDir)?.libraries.map(
    ({ name, head, sourceFingerprint }): EvalPinnedRecipeLibrary => ({
      name,
      head,
      sourceFingerprint,
    }),
  );
  return { recipeLibraries: { ...record.recipeLibraries, ...(pinned ? { pinned } : {}) } };
}

/**
 * What the trial's task binds: its selected names, and the project's own path for those it declares
 * only in RECIPE_LIBRARY_PATH. The node's inherited path is not used.
 */
export function trialTaskLibraries(
  run: Pick<Run, 'engineState' | 'domain'>,
  vars: SlotVars,
  project: ProjectVars,
): SelectedTaskLibraries | undefined {
  const selection = run.engineState?.evalExperiment?.recipeLibraries;
  if (!selection) return undefined;
  const { set } = resolveProjectCommandEnv(
    project.projectJson,
    projectCommandEnvOptions(vars, project, resolveEffectiveDomain(run.domain, vars.domain)),
  );
  const paths = selection.resolved.filter(({ kind }) => kind === 'path').map(({ name }) => name);
  return {
    names: selection.requested,
    path: recipeLibraryPathEntries(set.RECIPE_LIBRARY_PATH)
      .filter(({ name }) => paths.includes(name))
      .map(({ entry }) => entry)
      .join(':'),
  };
}

/** A no-recipe trial's terminal contract waives the verdicts only recipe tooling can record. */
export const noRecipeTerminalOptions = (run: Pick<Run, 'engineState'>): { noRecipes?: true } =>
  selectsNoRecipes(run.engineState?.evalExperiment) ? { noRecipes: true } : {};

/** What limits a trial worker's RECIPE_LIBRARY_PATH; empty without a selection and for a judge. */
export function trialLibraryBindings(
  run: TrialRun,
  vars: Pick<SlotVars, 'machine' | 'machineEnv'>,
  role?: string | null,
): Pick<ProjectCommandEnvOptions, 'selectedLibraries'> {
  const selection = run?.engineState?.evalExperiment?.recipeLibraries;
  if (!selection || role === 'review') return {};
  refusePoolLibraries(vars);
  const bound = boundLibraries(run);
  return {
    selectedLibraries: {
      names: selection.requested.length ? selection.harnessLibraries.split(',') : [],
      bound: new Map(bound?.libraries.map(({ name, path: root }) => [name, root])),
    },
  };
}

/**
 * workerShellPrefix for a relaunch that carries no project environment (reload, recovery, cold
 * continuation), so the replacement worker keeps the trial's libraries.
 */
export async function relaunchShellPrefix(
  vars: SlotVars,
  runId: string | undefined,
  contextId?: string,
): Promise<string> {
  return `${await trialLibraryShellPrefix(vars, runId, contextId)}${workerShellPrefix(vars.slotId, runId)}`;
}

/** Empty without a selection, and for the judge's session. */
async function trialLibraryShellPrefix(
  vars: SlotVars,
  runId: string | undefined,
  contextId: string | undefined,
): Promise<string> {
  const run = runId ? getRun(runId) : undefined;
  const role = run?.agentContexts?.find(({ id }) => id === contextId)?.role;
  const bindings = trialLibraryBindings(run, vars, role);
  if (!run || !bindings.selectedLibraries) return '';
  const project = await loadProjectVars(run.project);
  const { set } = resolveProjectCommandEnv(project.projectJson, {
    ...projectCommandEnvOptions(vars, project, resolveEffectiveDomain(run.domain, vars.domain)),
    ...bindings,
  });
  return LIBRARY_ENV.map((name) =>
    set[name] === undefined ? `unset ${name} && ` : `export ${name}=${shellQuote(set[name])} && `,
  ).join('');
}
