// project-integration-maturity.ts — Deterministic, read-only farm integration maturity inspector (L1-L5).
// Reads only project packs, pool configs, execution templates, and optional local slot checkouts from disk.
// Never spawns subprocesses, never runs project hooks, and never triggers source materialization.
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  type ExecutionTemplateEntry,
  type ExecutionTemplateGitRunner,
  type ExecutionTemplateSource,
  listExecutionTemplates,
  projectWorkerTemplateSource,
  resolveConfiguredExecutionTemplateSourcesAsync,
} from '@farmslot/agent-runtime';
import { resolveProjectDebriefPromptOverride, resolveTaskDebriefPrompt } from '@farmslot/handoff';
import {
  type ExecutionTemplateDefault,
  LEARNINGS_V1_HEADER,
  type PoolConfig,
  type ProjectIntegrationCapabilityStatus,
  type ProjectIntegrationCheck,
  type ProjectIntegrationLevel,
  type ProjectIntegrationLevelKey,
  projectIntegrationLevelLabel,
  type ProjectIntegrationMaturity,
  type ProjectIntegrationMaturityParams,
  type ProjectIntegrationMaturityResult,
  validateProjectRecipeConfig,
  type WorkerTerminalProjectConfig,
} from '@farmslot/protocol';
import {
  currentProjectSources,
  declaredProjectNames,
  farmslotRoot,
  isPackCopiedProject,
  projectsDirectory,
  type ProjectSourceContext,
  type RawProjectJson,
  readSourceRuntimeSettings,
  resolveRemoteRepo,
  resolveSourceBinding,
  validateExecutionTemplatesConfig,
} from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { observedProjectSourceContext } from '../sources/runtime.js';

import {
  loadPoolConfigs,
  observedProjectPackRoot,
  observedProjectRuntimeSettings,
} from './state.js';

const NON_READ_ONLY_FLOWS = ['dev', 'fix-bug', 'pr-complete', 'qa'] as const;
const LEARNINGS_TEMPLATE_FLOWS = ['dev', 'fix-bug', 'pr-complete'] as const;
const MAX_NEXT_STEPS = 3;

/** Pure no-op git runner so execution-template source resolution never spawns git. */
const NOOP_GIT_RUNNER: ExecutionTemplateGitRunner = async () => ({
  status: 1,
  stdout: '',
});

export interface BoundProjectSlot {
  slotId: string;
  machine: string;
  host: string;
  os: string;
  sshUser: string;
  repo: string;
  enabled: boolean;
  local: boolean;
}

export interface InspectSingleProjectInput {
  project: string;
  packRoot: string;
  boundSlots: readonly BoundProjectSlot[];
  /** Optional pre-merged runtime settings overlay (for source-managed or pack-copied projects). */
  runtimeSettings?: Record<string, unknown>;
  /** Optional already-verified source context (never materialized by maturity reads). */
  sourceContext?: ProjectSourceContext;
  /** Optional pack resolution error encountered before reading `project.json`. */
  packError?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional farm root override for resolving relative local slot repo paths. */
  farmRoot?: string;
}

export interface ProjectIntegrationInspectOptions extends ProjectIntegrationMaturityParams {
  projectsDir?: string;
  farmRoot?: string;
  pools?: readonly PoolConfig[];
  declaredProjects?: readonly string[] | null;
  resolveObservedPackRoot?: (project: string, legacyRoot: string) => string | undefined;
  readRuntimeSettings?: (project: string) => Promise<Record<string, unknown> | undefined>;
  resolveObservedSourceContext?: (project: string) => ProjectSourceContext | undefined;
  isLocalPool?: (pool: Pick<PoolConfig, 'host' | 'machine'>) => boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

interface RawProjectRecord extends Omit<RawProjectJson, 'vars'> {
  worker_terminal?: WorkerTerminalProjectConfig;
  vars?: Record<string, unknown>;
}

interface TemplateCatalogInspection {
  entries: ExecutionTemplateEntry[];
  unavailableCount: number;
  catalogError?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertValidProjectSelector(project: unknown): string | undefined {
  if (project === undefined) return undefined;
  if (
    typeof project !== 'string' ||
    !project.trim() ||
    project.trim() !== project ||
    project.includes('/') ||
    project.includes('\\') ||
    project === '.' ||
    project === '..'
  ) {
    throw new GatewayMethodError('INVALID_PARAMS', `Invalid project selector: ${String(project)}`);
  }
  return project;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasNonEmptyHook(hooks: unknown, key: string): boolean {
  if (!isPlainRecord(hooks) || !(key in hooks)) return false;
  const value = hooks[key];
  if (hasNonEmptyString(value)) return true;
  if (isPlainRecord(value)) {
    return Object.values(value).some((entry) => hasNonEmptyString(entry));
  }
  return false;
}

function hasDeclaredRecipeExampleVar(vars: unknown): boolean {
  if (!isPlainRecord(vars)) return false;
  return Object.entries(vars).some(
    ([key, value]) => /^recipe_example/i.test(key) && hasNonEmptyString(value),
  );
}

/** Strip embedded URL credentials (e.g. `https://user:token@host/org/repo`) before exposing or caching. */
function sanitizeRepoIdentity(repo: string): string {
  const trimmed = repo.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    } catch {
      return trimmed.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
    }
  }
  return trimmed;
}

function isValidKnowledgeDestination(vars: unknown): {
  configured: boolean;
  malformed: boolean;
  summary?: string;
} {
  if (
    !isPlainRecord(vars) ||
    !('knowledge_destination' in vars) ||
    vars.knowledge_destination === undefined
  ) {
    return { configured: false, malformed: false };
  }
  const dest = vars.knowledge_destination;
  if (!isPlainRecord(dest)) return { configured: false, malformed: true };
  if (hasNonEmptyString(dest.repo) && hasNonEmptyString(dest.path)) {
    return {
      configured: true,
      malformed: false,
      summary: `${sanitizeRepoIdentity(dest.repo)}:${dest.path.trim()}`,
    };
  }
  return { configured: false, malformed: true };
}

function validateHostedRecipeDeclaration(rawRecipe: unknown): { valid: boolean; error?: string } {
  if (rawRecipe === undefined) return { valid: false };
  try {
    validateProjectRecipeConfig(rawRecipe);
    return { valid: true };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function countPackRecipeFiles(packRoot: string): Promise<number> {
  const recipesDir = path.join(packRoot, 'recipes');
  try {
    const entries = await readdir(recipesDir, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      if (entry.isFile() || (await isExistingFile(path.join(recipesDir, entry.name)))) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

/** Resolve local checkout path matching slot-config's runtime rules (`~/` and farm-relative paths). */
export function resolveLocalSlotRepoPath(
  slot: Pick<BoundProjectSlot, 'repo' | 'os' | 'sshUser'>,
  farmRoot: string = farmslotRoot(),
): string {
  const repo = slot.repo.trim();
  if (repo === '~' || repo.startsWith('~/')) {
    return path.join(os.homedir(), repo.slice(2));
  }
  if (repo === '.' || repo.startsWith('./') || repo.startsWith('../')) {
    return path.resolve(farmRoot, repo);
  }
  const expanded = resolveRemoteRepo(repo, slot.os || os.platform(), slot.sshUser);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(farmRoot, expanded);
}

async function loadExecutionTemplates(
  projectName: string,
  packRoot: string,
  raw: RawProjectRecord,
  env: NodeJS.ProcessEnv,
  sourceContext?: ProjectSourceContext,
): Promise<TemplateCatalogInspection> {
  const sources: ExecutionTemplateSource[] = [
    projectWorkerTemplateSource(projectName, path.join(packRoot, 'templates')),
  ];
  let unavailableCount = 0;
  if (raw.execution_templates !== undefined) {
    try {
      validateExecutionTemplatesConfig(raw as RawProjectJson, path.join(packRoot, 'project.json'));
    } catch (error) {
      return {
        entries: [],
        unavailableCount: 0,
        catalogError: error instanceof Error ? error.message : String(error),
      };
    }
    try {
      const activeSources = currentProjectSources() ?? sourceContext;
      const configured = await resolveConfiguredExecutionTemplateSourcesAsync(
        raw.execution_templates,
        {
          projectPackRoot: packRoot,
          env,
          resolveSourceBinding: activeSources
            ? (selection) => resolveSourceBinding(selection, activeSources.materialization)
            : undefined,
        },
        NOOP_GIT_RUNNER,
      );
      sources.push(...configured.sources);
      unavailableCount = configured.unavailable.length;
    } catch (error) {
      return {
        entries: [],
        unavailableCount: 0,
        catalogError: error instanceof Error ? error.message : String(error),
      };
    }
  }
  try {
    const entries = listExecutionTemplates({ sources, includeShadowed: false });
    return { entries, unavailableCount };
  } catch (error) {
    return {
      entries: [],
      unavailableCount,
      catalogError: error instanceof Error ? error.message : String(error),
    };
  }
}

function defaultRuleMatchesFlow(rule: ExecutionTemplateDefault, flow: string): boolean {
  if (!isPlainRecord(rule) || !isPlainRecord(rule.when)) return false;
  if (rule.when.flow !== undefined && rule.when.flow !== flow) return false;
  if (rule.when.domain !== undefined || rule.when.platform !== undefined) return false;
  if (rule.when.runMode !== undefined && rule.when.runMode !== 'autonomous') return false;
  return true;
}

/**
 * Resolve the primary autonomous template for `flow` matching `selectExecutionTemplate()`'s
 * declaration-order default precedence. Never falls back silently when an explicit matching
 * default rule targets a missing template.
 */
function selectPrimaryFlowTemplate(
  flow: string,
  entries: readonly ExecutionTemplateEntry[],
  defaults: readonly ExecutionTemplateDefault[] | undefined,
): { entry?: ExecutionTemplateEntry; unresolvedDefaultId?: string } {
  const flowEntries = entries.filter((entry) => entry.flow === flow);

  if (Array.isArray(defaults)) {
    const firstMatch = defaults.find((rule) => defaultRuleMatchesFlow(rule, flow));
    if (firstMatch && hasNonEmptyString(firstMatch.templateId)) {
      const target = flowEntries.find((entry) => entry.id === firstMatch.templateId);
      if (target) return { entry: target };
      return { unresolvedDefaultId: firstMatch.templateId };
    }
  }

  if (flowEntries.length === 0) return {};

  const nonInteractive = flowEntries.filter(
    (entry) =>
      !entry.id.endsWith('/interactive') &&
      !(
        typeof entry.frontmatter?.checklist === 'string' &&
        entry.frontmatter.checklist.trim().toLowerCase() === 'none'
      ),
  );
  const entry =
    flowEntries.find((candidate) => candidate.id === `${flow}/default`) ??
    (nonInteractive.length === 1 ? nonInteractive[0] : undefined) ??
    (flowEntries.length === 1 ? flowEntries[0] : undefined);
  return entry ? { entry } : {};
}

function findUnresolvedDefaultTargets(
  entries: readonly ExecutionTemplateEntry[],
  defaults: readonly ExecutionTemplateDefault[] | undefined,
): string[] {
  if (!Array.isArray(defaults) || defaults.length === 0) return [];
  const availableIds = new Set(entries.map((entry) => entry.id));
  const unresolved: string[] = [];
  for (const rule of defaults) {
    if (!isPlainRecord(rule) || !hasNonEmptyString(rule.templateId)) {
      unresolved.push('(invalid default rule)');
      continue;
    }
    if (!availableIds.has(rule.templateId)) {
      unresolved.push(rule.templateId);
    }
  }
  return [...new Set(unresolved)];
}

function evaluateHooksSlots(
  raw: RawProjectRecord | null,
  boundSlots: readonly BoundProjectSlot[],
  packError?: string,
): ProjectIntegrationCheck {
  const present: string[] = [];
  const missing: string[] = [];

  if (raw && !packError) {
    present.push('project.json valid');
  } else {
    missing.push('valid project.json');
  }

  if (boundSlots.length > 0) {
    const enabledCount = boundSlots.filter((slot) => slot.enabled).length;
    present.push(
      enabledCount === boundSlots.length
        ? `${boundSlots.length} bound slot(s)`
        : `${boundSlots.length} bound slot(s) (${enabledCount} enabled)`,
    );
  } else {
    missing.push('bound slot in pool');
  }

  const hooks = raw?.hooks;
  for (const hookName of ['setup', 'preflight', 'health_check'] as const) {
    if (hasNonEmptyHook(hooks, hookName)) present.push(`hooks.${hookName}`);
    else missing.push(`hooks.${hookName}`);
  }
  if (hasNonEmptyString(raw?.ci?.local_check)) present.push('ci.local_check');
  else missing.push('ci.local_check');

  const status: ProjectIntegrationCapabilityStatus =
    missing.length === 0
      ? 'ready'
      : raw && !packError && present.length > 1
        ? 'partial'
        : 'missing';

  const summary =
    status === 'ready'
      ? `Pack valid, ${boundSlots.length} slot(s), core hooks ready`
      : packError
        ? `Pack unreadable: ${packError}`
        : `Missing ${missing.join(', ')}`;

  return {
    id: 'hooks-slots',
    label: 'Hooks & Slots',
    shortLabel: 'Hooks',
    targetLevel: 1,
    status,
    summary,
    present,
    missing,
  };
}

function evaluateRecipes(
  raw: RawProjectRecord | null,
  packRecipeFileCount: number,
): ProjectIntegrationCheck {
  const present: string[] = [];
  const missing: string[] = [];

  const hooks = raw?.hooks;
  const hostedRecipe = validateHostedRecipeDeclaration(raw?.recipe);

  if (hostedRecipe.valid) {
    present.push('hosted recipe provider (actions, doctor, run)');
  } else {
    if (hasNonEmptyHook(hooks, 'recipe_action_manifest')) {
      present.push('recipe_action_manifest');
    } else {
      missing.push('hooks.recipe_action_manifest');
    }

    if (hasNonEmptyHook(hooks, 'recipe_doctor')) {
      present.push('recipe_doctor');
    } else {
      missing.push('hooks.recipe_doctor');
    }

    if (hasNonEmptyHook(hooks, 'recipe_run')) {
      present.push('recipe_run');
    } else {
      missing.push('hooks.recipe_run');
    }

    if (hostedRecipe.error) {
      missing.push(`invalid recipe config (${hostedRecipe.error})`);
    }
  }

  const hasRecipeDir = hasNonEmptyString(raw?.paths?.recipe_dir);
  const hasRecipeLibraries = hostedRecipe.valid && (raw?.recipe?.libraries?.length ?? 0) > 0;
  const hasRecipeChecks = hostedRecipe.valid && (raw?.recipe?.checks?.length ?? 0) > 0;
  const hasExampleVar = hasDeclaredRecipeExampleVar(raw?.vars);

  if (
    hasRecipeDir ||
    hasRecipeLibraries ||
    hasRecipeChecks ||
    packRecipeFileCount > 0 ||
    hasExampleVar
  ) {
    const sources: string[] = [];
    if (hasRecipeDir) sources.push('paths.recipe_dir');
    if (hasRecipeLibraries) sources.push(`${raw!.recipe!.libraries!.length} library(ies)`);
    if (hasRecipeChecks) sources.push(`${raw!.recipe!.checks!.length} check(s)`);
    if (packRecipeFileCount > 0) sources.push(`${packRecipeFileCount} pack recipe file(s)`);
    if (hasExampleVar && sources.length === 0) sources.push('recipe example var');
    present.push(`recipes declared (${sources.join(', ')})`);
  } else {
    missing.push('paths.recipe_dir or recipe files');
  }

  const status: ProjectIntegrationCapabilityStatus =
    missing.length === 0 ? 'ready' : present.length > 0 ? 'partial' : 'missing';

  return {
    id: 'recipes',
    label: 'Executable Recipes',
    shortLabel: 'Recipes',
    targetLevel: 2,
    status,
    summary:
      status === 'ready'
        ? hostedRecipe.valid
          ? 'Hosted recipe provider and recipes configured'
          : 'Manifest, doctor, runner hooks, and recipes configured'
        : status === 'partial'
          ? `Missing ${missing.join(', ')}`
          : 'No executable recipe hooks or hosted recipe provider configured',
    present,
    missing,
  };
}

function evaluateTemplatesGate(
  raw: RawProjectRecord | null,
  catalog: TemplateCatalogInspection,
): ProjectIntegrationCheck {
  const present: string[] = [];
  const missing: string[] = [];

  const execTemplates = isPlainRecord(raw?.execution_templates)
    ? raw.execution_templates
    : undefined;
  const hasCatalogConfig = raw?.execution_templates !== undefined;
  const defaults = Array.isArray(execTemplates?.defaults)
    ? (execTemplates.defaults as ExecutionTemplateDefault[])
    : undefined;
  const hasDefaults = (defaults?.length ?? 0) > 0;
  const unresolvedDefaults = findUnresolvedDefaultTargets(catalog.entries, defaults);

  if (catalog.catalogError) {
    missing.push(`valid execution_templates (${catalog.catalogError})`);
  } else if (hasCatalogConfig && catalog.entries.length > 0) {
    present.push(`execution_templates (${catalog.entries.length} template(s))`);
  } else if (catalog.entries.length > 0) {
    present.push(`${catalog.entries.length} local worker template(s)`);
    missing.push('execution_templates config');
  } else {
    missing.push('execution_templates sources/templates');
  }

  if (!catalog.catalogError) {
    if (hasDefaults && unresolvedDefaults.length === 0) {
      present.push(`execution_templates.defaults (${defaults!.length})`);
    } else if (hasDefaults) {
      missing.push(`unresolved default template(s): ${unresolvedDefaults.join(', ')}`);
    } else {
      missing.push('execution_templates.defaults');
    }
  }

  const workerTerminal = isPlainRecord(raw?.worker_terminal)
    ? (raw.worker_terminal as WorkerTerminalProjectConfig)
    : undefined;
  if (workerTerminal?.requireSignal === true) {
    present.push('worker_terminal.requireSignal');
  } else {
    missing.push('worker_terminal.requireSignal');
  }

  const terminalFlows = isPlainRecord(workerTerminal?.flows) ? workerTerminal.flows : undefined;
  const acceptanceRequired =
    (isPlainRecord(workerTerminal?.acceptance) && workerTerminal.acceptance.require === true) ||
    (terminalFlows !== undefined &&
      Object.values(terminalFlows).some(
        (flow) =>
          isPlainRecord(flow) && isPlainRecord(flow.acceptance) && flow.acceptance.require === true,
      ));
  if (acceptanceRequired) {
    present.push('acceptance.require');
  } else {
    missing.push('acceptance.require');
  }

  const status: ProjectIntegrationCapabilityStatus =
    missing.length === 0 ? 'ready' : present.length > 0 ? 'partial' : 'missing';

  const detail =
    catalog.unavailableCount > 0
      ? `${catalog.unavailableCount} configured execution_templates source(s) unavailable on this host`
      : undefined;

  return {
    id: 'templates-gate',
    label: 'Templates & Gate',
    shortLabel: 'Templates',
    targetLevel: 3,
    status,
    summary:
      status === 'ready'
        ? 'Catalog, verified defaults, signal, and acceptance gate active'
        : status === 'partial'
          ? `Missing ${missing.join(', ')}`
          : 'Execution templates and terminal gates not configured',
    present,
    missing,
    ...(detail ? { detail } : {}),
  };
}

function validateDebriefPromptFile(
  packRoot: string,
  projectPromptFile: string | undefined,
  templatePromptFile?: string,
): { ok: boolean; label?: string; error?: string } {
  try {
    const override = resolveProjectDebriefPromptOverride({
      projectDir: packRoot,
      ...(projectPromptFile !== undefined ? { projectPromptFile } : {}),
      ...(templatePromptFile !== undefined ? { templatePromptFile } : {}),
    });
    if (!override) return { ok: false };
    const resolved = resolveTaskDebriefPrompt(override);
    return { ok: true, label: resolved.path ?? override.filePath };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function evaluateDebriefRetros(
  raw: RawProjectRecord | null,
  packRoot: string,
  templates: readonly ExecutionTemplateEntry[],
): ProjectIntegrationCheck {
  const present: string[] = [];
  const missing: string[] = [];

  const debriefConfig = isPlainRecord(raw?.debrief) ? raw.debrief : undefined;
  const projectPromptFile = hasNonEmptyString(debriefConfig?.prompt_file)
    ? debriefConfig.prompt_file
    : undefined;
  const hasDebriefConfig = debriefConfig !== undefined;
  const defaults =
    isPlainRecord(raw?.execution_templates) && Array.isArray(raw.execution_templates.defaults)
      ? (raw.execution_templates.defaults as ExecutionTemplateDefault[])
      : undefined;

  const enabledFlows: Array<{ flow: string; templatePromptFile?: string }> = [];
  const missingFlows: string[] = [];
  for (const flow of NON_READ_ONLY_FLOWS) {
    const { entry, unresolvedDefaultId } = selectPrimaryFlowTemplate(flow, templates, defaults);
    if (unresolvedDefaultId) {
      missingFlows.push(`${flow} (unresolved default ${unresolvedDefaultId})`);
      continue;
    }
    if (!entry) continue;
    if (entry.frontmatter?.postRunDebrief === true) {
      const templatePromptFile = hasNonEmptyString(entry.frontmatter.debriefPromptFile)
        ? entry.frontmatter.debriefPromptFile
        : undefined;
      enabledFlows.push({ flow, ...(templatePromptFile ? { templatePromptFile } : {}) });
    } else {
      missingFlows.push(flow);
    }
  }

  let promptValid = false;
  if (enabledFlows.length > 0) {
    const validatedLabels = new Set<string>();
    const promptErrors: string[] = [];
    for (const item of enabledFlows) {
      if (projectPromptFile === undefined && item.templatePromptFile === undefined) {
        promptErrors.push(`${item.flow}: missing debrief.prompt_file`);
        continue;
      }
      const check = validateDebriefPromptFile(packRoot, projectPromptFile, item.templatePromptFile);
      if (check.ok) {
        if (check.label) validatedLabels.add(check.label);
      } else {
        promptErrors.push(
          `${item.flow}: ${check.error ?? item.templatePromptFile ?? projectPromptFile ?? 'invalid prompt'}`,
        );
      }
    }
    if (promptErrors.length === 0) {
      promptValid = true;
      present.push(`debrief prompt verified (${[...validatedLabels].join(', ')})`);
    } else {
      missing.push(`valid debrief prompt (${promptErrors.join('; ')})`);
    }
  } else if (projectPromptFile !== undefined) {
    const check = validateDebriefPromptFile(packRoot, projectPromptFile);
    if (check.ok) {
      promptValid = true;
      present.push(`debrief.prompt_file (${check.label})`);
    } else {
      missing.push(`valid debrief.prompt_file (${check.error ?? projectPromptFile})`);
    }
  } else {
    missing.push('debrief.prompt_file');
  }

  if (enabledFlows.length > 0) {
    present.push(`postRunDebrief: true (${enabledFlows.map((item) => item.flow).join(', ')})`);
  }
  if (missingFlows.length > 0) {
    missing.push(`postRunDebrief: true on ${missingFlows.join(', ')}`);
  } else if (enabledFlows.length === 0) {
    missing.push('non-read-only templates with postRunDebrief: true');
  }

  const allFlowsReady = enabledFlows.length > 0 && missingFlows.length === 0;
  let status: ProjectIntegrationCapabilityStatus;
  if (promptValid && allFlowsReady) {
    status = 'ready';
  } else if (hasDebriefConfig || enabledFlows.length > 0) {
    status = 'partial';
  } else {
    status = 'missing';
  }

  const summary =
    status === 'ready'
      ? `Prompt verified and postRunDebrief enabled on ${enabledFlows.map((item) => item.flow).join(', ')}`
      : status === 'partial'
        ? hasDebriefConfig && enabledFlows.length === 0
          ? 'debrief configured in project.json, but templates do not set postRunDebrief: true'
          : `Missing ${missing.join('; ')}`
        : 'Post-run debrief and retros not configured';

  return {
    id: 'debrief-retros',
    label: 'Debrief / Retros',
    shortLabel: 'Debrief',
    targetLevel: 4,
    status,
    summary,
    present,
    missing,
  };
}

async function evaluateLearnings(
  raw: RawProjectRecord | null,
  templates: readonly ExecutionTemplateEntry[],
): Promise<ProjectIntegrationCheck> {
  const present: string[] = [];
  const missing: string[] = [];

  const defaults =
    isPlainRecord(raw?.execution_templates) && Array.isArray(raw.execution_templates.defaults)
      ? (raw.execution_templates.defaults as ExecutionTemplateDefault[])
      : undefined;

  const primaryTemplates: Array<{ label: string; entry?: ExecutionTemplateEntry }> = [];
  for (const flow of LEARNINGS_TEMPLATE_FLOWS) {
    const { entry, unresolvedDefaultId } = selectPrimaryFlowTemplate(flow, templates, defaults);
    if (unresolvedDefaultId) {
      primaryTemplates.push({ label: `${flow} (unresolved ${unresolvedDefaultId})` });
    } else if (entry) {
      primaryTemplates.push({ label: flow, entry });
    }
  }

  const templatesToInspect =
    primaryTemplates.length > 0
      ? primaryTemplates
      : templates.map((entry) => ({ label: entry.id, entry }));

  const withLearnings: string[] = [];
  const withoutLearnings: string[] = [];

  await Promise.all(
    templatesToInspect.map(async ({ label, entry }) => {
      if (!entry) {
        withoutLearnings.push(label);
        return;
      }
      try {
        const content = await readFile(entry.path, 'utf8');
        if (content.includes(LEARNINGS_V1_HEADER)) withLearnings.push(label);
        else withoutLearnings.push(label);
      } catch {
        withoutLearnings.push(label);
      }
    }),
  );

  withLearnings.sort();
  withoutLearnings.sort();

  const hasAnyLearnings = withLearnings.length > 0;
  const allTemplatesInstructLearnings = hasAnyLearnings && withoutLearnings.length === 0;

  if (hasAnyLearnings) {
    present.push(
      `# Learnings v1 in templates (${withLearnings.length}/${templatesToInspect.length})`,
    );
  }
  if (!hasAnyLearnings) {
    missing.push('# Learnings v1 instructions in templates');
  } else if (withoutLearnings.length > 0) {
    missing.push(`# Learnings v1 missing in ${withoutLearnings.join(', ')}`);
  }

  const knowledgeDest = isValidKnowledgeDestination(raw?.vars);
  if (knowledgeDest.configured) {
    present.push(`vars.knowledge_destination (${knowledgeDest.summary})`);
  } else if (knowledgeDest.malformed) {
    missing.push('valid vars.knowledge_destination ({ repo, path })');
  } else {
    missing.push('vars.knowledge_destination');
  }

  let status: ProjectIntegrationCapabilityStatus;
  if (allTemplatesInstructLearnings && knowledgeDest.configured) {
    status = 'ready';
  } else if (hasAnyLearnings || knowledgeDest.configured) {
    status = 'partial';
  } else {
    status = 'missing';
  }

  const summary =
    status === 'ready'
      ? `Templates instruct # Learnings v1 and route to ${knowledgeDest.summary}`
      : status === 'partial'
        ? hasAnyLearnings && !knowledgeDest.configured
          ? 'Templates instruct # Learnings v1, missing vars.knowledge_destination'
          : `Missing ${missing.join('; ')}`
        : 'Neither # Learnings v1 templates nor vars.knowledge_destination configured';

  return {
    id: 'learnings',
    label: 'Learnings v1',
    shortLabel: 'Learnings v1',
    targetLevel: 5,
    status,
    summary,
    present,
    missing,
  };
}

async function hasSymlinkParity(agentsPath: string, claudePath: string): Promise<boolean> {
  try {
    const [agentsLstat, claudeLstat] = await Promise.all([lstat(agentsPath), lstat(claudePath)]);
    if (!agentsLstat.isSymbolicLink() && !claudeLstat.isSymbolicLink()) return false;
    const [agentsReal, claudeReal] = await Promise.all([
      realpath(agentsPath),
      realpath(claudePath),
    ]);
    return agentsReal === claudeReal;
  } catch {
    return false;
  }
}

async function hasFarmslotSkillsPackage(repoDir: string): Promise<boolean> {
  const pkgPath = path.join(repoDir, 'package.json');
  try {
    const parsed: unknown = JSON.parse(await readFile(pkgPath, 'utf8'));
    if (!isPlainRecord(parsed)) return false;
    const deps = isPlainRecord(parsed.dependencies) ? parsed.dependencies : undefined;
    const devDeps = isPlainRecord(parsed.devDependencies) ? parsed.devDependencies : undefined;
    return Boolean(deps?.['@farmslot/skills'] || devDeps?.['@farmslot/skills']);
  } catch {
    return false;
  }
}

async function hasAgentsSkillsDir(repoDir: string): Promise<boolean> {
  const skillsDir = path.join(repoDir, '.agents', 'skills');
  try {
    const entries = await readdir(skillsDir);
    return entries.some((entry) => !entry.startsWith('.'));
  } catch {
    return false;
  }
}

async function evaluateSkillsDocs(
  boundSlots: readonly BoundProjectSlot[],
  farmRoot: string,
): Promise<{ check: ProjectIntegrationCheck; localCheckoutsInspected: number }> {
  const sortedLocalCandidates = [...boundSlots]
    .filter((slot) => slot.local && hasNonEmptyString(slot.repo))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.slotId.localeCompare(b.slotId);
    });

  const uniqueExistingRepos: string[] = [];
  const seenRepos = new Set<string>();
  for (const slot of sortedLocalCandidates) {
    const resolved = resolveLocalSlotRepoPath(slot, farmRoot);
    if (seenRepos.has(resolved)) continue;
    if (await isExistingDirectory(resolved)) {
      seenRepos.add(resolved);
      uniqueExistingRepos.push(resolved);
    }
  }

  if (uniqueExistingRepos.length === 0) {
    const detail =
      boundSlots.length === 0
        ? 'Bind a local slot checkout on the gateway host to inspect AGENTS.md, CLAUDE.md, and skills.'
        : 'Bound slots are on remote hosts or their checkout paths are not mounted on the gateway host.';
    return {
      localCheckoutsInspected: 0,
      check: {
        id: 'skills-docs',
        label: 'Repo Docs & Skills',
        shortLabel: 'Docs/Skills',
        targetLevel: 5,
        optional: true,
        status: 'unknown',
        summary:
          boundSlots.length === 0
            ? 'No bound slots to inspect'
            : 'Remote-only checkout (skipped on gateway host)',
        present: [],
        missing: [],
        detail,
      },
    };
  }

  const repoDir = uniqueExistingRepos[0]!;
  const agentsPath = path.join(repoDir, 'AGENTS.md');
  const claudePath = path.join(repoDir, 'CLAUDE.md');
  const [hasAgents, hasClaude, symlinkParity, hasPkgSkills, hasDirSkills] = await Promise.all([
    isExistingFile(agentsPath),
    isExistingFile(claudePath),
    hasSymlinkParity(agentsPath, claudePath),
    hasFarmslotSkillsPackage(repoDir),
    hasAgentsSkillsDir(repoDir),
  ]);

  const present: string[] = [];
  const missing: string[] = [];
  const notes: string[] = [];

  if (hasAgents && hasClaude && symlinkParity) {
    present.push('AGENTS.md + CLAUDE.md (symlink parity)');
  } else {
    if (hasAgents) present.push('AGENTS.md');
    else missing.push('AGENTS.md');
    if (hasClaude) present.push('CLAUDE.md');
    else missing.push('CLAUDE.md');
    if (hasAgents && hasClaude && !symlinkParity) {
      notes.push(
        'CLAUDE.md and AGENTS.md are separate files (symlink CLAUDE.md -> AGENTS.md for parity)',
      );
    }
  }

  if (hasPkgSkills || hasDirSkills) {
    const skillSources: string[] = [];
    if (hasPkgSkills) skillSources.push('@farmslot/skills in package.json');
    if (hasDirSkills) skillSources.push('.agents/skills/');
    present.push(skillSources.join(' + '));
  } else {
    missing.push('@farmslot/skills or .agents/skills/');
  }

  const status: ProjectIntegrationCapabilityStatus =
    missing.length === 0 ? 'ready' : present.length > 0 ? 'partial' : 'missing';

  const summary =
    status === 'ready'
      ? symlinkParity
        ? 'AGENTS.md/CLAUDE.md symlinked + skills present'
        : 'AGENTS.md, CLAUDE.md, and skills present'
      : status === 'partial'
        ? `Missing ${missing.join(', ')}`
        : 'Missing AGENTS.md, CLAUDE.md, and skills wiring';

  return {
    localCheckoutsInspected: 1,
    check: {
      id: 'skills-docs',
      label: 'Repo Docs & Skills',
      shortLabel: 'Docs/Skills',
      targetLevel: 5,
      optional: true,
      status,
      summary,
      present,
      missing,
      ...(notes.length > 0 ? { detail: notes.join('; ') } : {}),
    },
  };
}

function computeMaturityLevel(checks: readonly ProjectIntegrationCheck[]): ProjectIntegrationLevel {
  const statusById = new Map(checks.map((check) => [check.id, check.status]));
  if (statusById.get('hooks-slots') !== 'ready') return 1;
  if (statusById.get('recipes') !== 'ready') return 1;
  if (statusById.get('templates-gate') !== 'ready') return 2;
  if (statusById.get('debrief-retros') !== 'ready') return 3;
  if (statusById.get('learnings') !== 'ready') return 4;
  return 5;
}

function buildNextSteps(project: string, checks: readonly ProjectIntegrationCheck[]): string[] {
  const steps: string[] = [];
  for (const check of checks) {
    if (steps.length >= MAX_NEXT_STEPS) break;
    if (check.status === 'ready' || check.status === 'unknown') continue;
    switch (check.id) {
      case 'hooks-slots':
        steps.push(`Complete L1 pack baseline for ${project}: add ${check.missing.join(', ')}.`);
        break;
      case 'recipes':
        steps.push(`Enable L2 executable recipes: configure ${check.missing.join(', ')}.`);
        break;
      case 'templates-gate':
        steps.push(`Enable L3 templates & gate: configure ${check.missing.join(', ')}.`);
        break;
      case 'debrief-retros':
        steps.push(`Enable L4 debrief/retros: add ${check.missing.join(', ')}.`);
        break;
      case 'learnings':
        steps.push(`Complete L5 learnings loop: configure ${check.missing.join(', ')}.`);
        break;
      case 'skills-docs':
        steps.push(`Add repo agent docs/skills: ${check.missing.join(', ')}.`);
        break;
    }
  }
  return steps;
}

export async function inspectProjectIntegrationMaturity(
  input: InspectSingleProjectInput,
): Promise<ProjectIntegrationMaturity> {
  const projectJsonPath = path.join(input.packRoot, 'project.json');
  let raw: RawProjectRecord | null = null;
  let packError = input.packError;

  if (!packError) {
    try {
      const parsed: unknown = JSON.parse(await readFile(projectJsonPath, 'utf8'));
      if (!isPlainRecord(parsed)) {
        packError = 'project.json root must be a JSON object';
      } else {
        raw = input.runtimeSettings
          ? ({ ...parsed, ...input.runtimeSettings } as RawProjectRecord)
          : (parsed as RawProjectRecord);
      }
    } catch (error) {
      packError = error instanceof Error ? error.message : String(error);
    }
  }

  const farmRoot = input.farmRoot ?? farmslotRoot();
  const [packRecipeFileCount, catalog, skillsEvaluation] = await Promise.all([
    raw ? countPackRecipeFiles(input.packRoot) : Promise.resolve(0),
    raw
      ? loadExecutionTemplates(
          input.project,
          input.packRoot,
          raw,
          input.env ?? process.env,
          input.sourceContext,
        )
      : Promise.resolve<TemplateCatalogInspection>({ entries: [], unavailableCount: 0 }),
    evaluateSkillsDocs(input.boundSlots, farmRoot),
  ]);

  const hooksSlots = evaluateHooksSlots(raw, input.boundSlots, packError);
  const recipes = evaluateRecipes(raw, packRecipeFileCount);
  const templatesGate = evaluateTemplatesGate(raw, catalog);
  const debriefRetros = evaluateDebriefRetros(raw, input.packRoot, catalog.entries);
  const learnings = await evaluateLearnings(raw, catalog.entries);

  const checks: ProjectIntegrationCheck[] = [
    hooksSlots,
    recipes,
    templatesGate,
    debriefRetros,
    learnings,
    skillsEvaluation.check,
  ];

  const level = computeMaturityLevel(checks);
  const summary = {
    ready: checks.filter((check) => check.status === 'ready').length,
    partial: checks.filter((check) => check.status === 'partial').length,
    missing: checks.filter((check) => check.status === 'missing').length,
    unknown: checks.filter((check) => check.status === 'unknown').length,
  };

  return {
    project: input.project,
    level,
    levelLabel: projectIntegrationLevelLabel(level),
    boundSlots: input.boundSlots.length,
    enabledSlots: input.boundSlots.filter((slot) => slot.enabled).length,
    localCheckoutsInspected: skillsEvaluation.localCheckoutsInspected,
    summary,
    checks,
    nextSteps: buildNextSteps(input.project, checks),
    ...(packError ? { packError } : {}),
  };
}

/** Discover project directories including symlinked packs, matching `loadProjectConfigs`. */
async function discoverProjectNames(
  projectsDir: string,
  declared: readonly string[] | null,
): Promise<string[]> {
  if (declared) return [...new Set(declared)].sort((a, b) => a.localeCompare(b));
  try {
    const entries = await readdir(projectsDir);
    const names: string[] = [];
    for (const name of entries) {
      if (await isExistingFile(path.join(projectsDir, name, 'project.json'))) {
        names.push(name);
      }
    }
    return names.sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function inspectProjectsIntegrationMaturity(
  options: ProjectIntegrationInspectOptions = {},
): Promise<ProjectIntegrationMaturityResult> {
  const filterProject = assertValidProjectSelector(options.project);
  const projectsDir = options.projectsDir ?? projectsDirectory();
  const farmRoot = options.farmRoot ?? farmslotRoot();
  const declared =
    options.declaredProjects !== undefined
      ? options.declaredProjects
      : (declaredProjectNames() ?? null);
  const pools = options.pools ?? (await loadPoolConfigs());
  const localPoolCheck =
    options.isLocalPool ??
    ((pool: Pick<PoolConfig, 'host' | 'machine'>) => isLocal(pool.host, pool.machine));

  const slotsByProject = new Map<string, BoundProjectSlot[]>();
  for (const pool of pools) {
    const local = localPoolCheck(pool);
    for (const slot of pool.slots) {
      const projectName = slot.project || pool.project;
      if (!projectName) continue;
      const list = slotsByProject.get(projectName) ?? [];
      list.push({
        slotId: slot.id,
        machine: pool.machine,
        host: pool.host,
        os: pool.os,
        sshUser: pool.sshUser,
        repo: slot.repo,
        enabled: slot.enabled !== false && slot.mode !== 'disabled',
        local,
      });
      slotsByProject.set(projectName, list);
    }
  }

  const discovered = await discoverProjectNames(projectsDir, declared);
  const projectNames = filterProject
    ? discovered.filter((name) => name === filterProject)
    : discovered;

  if (filterProject && projectNames.length === 0) {
    throw new GatewayMethodError('NOT_FOUND', `Project not found: ${filterProject}`);
  }

  // Never trigger source materialization or git verification during a read-only maturity probe.
  const resolveObservedRoot =
    options.resolveObservedPackRoot ??
    ((name: string, legacyRoot: string) => (declared ? observedProjectPackRoot(name) : legacyRoot));

  const readRuntime =
    options.readRuntimeSettings ??
    (async (name: string) => {
      if (declared) {
        return observedProjectRuntimeSettings(name) as Record<string, unknown> | undefined;
      }
      if (!isPackCopiedProject(name)) return undefined;
      return (await readSourceRuntimeSettings(name)) as Record<string, unknown> | undefined;
    });

  const resolveObservedContext =
    options.resolveObservedSourceContext ??
    ((name: string) => (declared ? observedProjectSourceContext(name) : undefined));

  const projects = await Promise.all(
    projectNames.map(async (name) => {
      const legacyRoot = path.join(projectsDir, name);
      let packRoot = legacyRoot;
      let packError: string | undefined;
      let runtimeSettings: Record<string, unknown> | undefined;
      const sourceContext = resolveObservedContext(name);
      try {
        const observedRoot = resolveObservedRoot(name, legacyRoot);
        if (observedRoot === undefined) {
          packError = `the gateway has no loaded config for ${name}'s current source; retry once it loads, or check the gateway log`;
        } else {
          packRoot = observedRoot;
          runtimeSettings = await readRuntime(name);
        }
      } catch (error) {
        packError = error instanceof Error ? error.message : String(error);
      }
      return inspectProjectIntegrationMaturity({
        project: name,
        packRoot,
        boundSlots: slotsByProject.get(name) ?? [],
        ...(runtimeSettings ? { runtimeSettings } : {}),
        ...(sourceContext ? { sourceContext } : {}),
        ...(packError ? { packError } : {}),
        ...(options.env ? { env: options.env } : {}),
        farmRoot,
      });
    }),
  );

  const byLevel: Record<ProjectIntegrationLevelKey, number> = {
    L1: 0,
    L2: 0,
    L3: 0,
    L4: 0,
    L5: 0,
  };
  for (const project of projects) {
    byLevel[`L${project.level}`]++;
  }

  return {
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    projects,
    summary: {
      totalProjects: projects.length,
      byLevel,
    },
  };
}
