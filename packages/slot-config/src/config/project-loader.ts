import path from 'node:path';

import {
  deepFreeze,
  isValidDomainName,
  normalizeProjectWorkflowDefaults,
  parseAutoFailover,
  parsePrivacyTier,
  parseProjectComputerUse,
  type ProjectConfig,
  validateQaConfig,
} from '@farmslot/protocol';
import { resolveApprovalPolicy } from '@farmslot/protocol/review-approval-policy.cjs';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { readJsonFile } from '../json-file-cache.js';
import { parseProjectOwnedPaths } from '../owned-paths.js';
import { projectSourceContext, resolveSourceBinding } from '../source-binding.js';
import {
  readSourceRuntimeSettings,
  type SourceRuntimeSettings,
  usesRuntimeSettings,
} from '../source-runtime-settings.js';

import { parseIsolationPolicies } from './isolation-policy.js';
import { currentProjectsDir } from './paths.js';
import { resolveProjectRuntimeDirName } from './project-fields.js';
import {
  normalizeRawProjectDebrief,
  normalizeRawProjectRoadmap,
  normalizeRawSlotSelection,
} from './project-normalizers.js';
import type { ProjectVars, RawProjectJson } from './project-types.js';
import { validateRuntimeCapabilitiesConfig } from './runtime-capabilities-validate.js';
import { normalizeRawStaticReview } from './static-review.js';
import {
  validateCommandEnvConfig,
  validateExecutionTemplatesConfig,
  validateRequiredSkillsConfig,
} from './validate-execution-templates.js';
import { validatePrepareConfig } from './validate-prepare.js';
import {
  validateAutoRecoveryConfig,
  validateBacklogConfig,
  validateEvalHarnessesConfig,
  validatePublicationReviewConfig,
  validateReviewConfig,
  validateRoadmapConfig,
  validateScriptedConfig,
} from './validate-review-and-flows.js';

/** The vars built from one version of a project's project.json and runtime settings. */
interface CachedProjectVars {
  /** The pack version the vars came from; a new materialization replaces the entry. */
  source: string;
  document: unknown;
  settings: SourceRuntimeSettings | undefined;
  value: ProjectVars;
}

// Hot paths (live-recipe context, task-dir resolution, timers) load project vars many times a
// second. The vars are rebuilt and revalidated only when readJsonFile hands back another version
// of project.json or of its runtime settings, so an edit is seen by the next call. One entry per
// project, so retired pack materializations are not retained.
const projectVarsCache = new Map<string, CachedProjectVars>();

export function invalidateProjectVarsCache(projectName?: string): void {
  if (!projectName) projectVarsCache.clear();
  else projectVarsCache.delete(projectName);
}

function validateProjectConfigSections(
  projectJson: RawProjectJson,
  projectConfig: string,
): { debrief: ProjectConfig['debrief'] | undefined } {
  parseProjectOwnedPaths(projectJson.fixtures?.owned_paths);
  validateAutoRecoveryConfig(projectJson, projectConfig);
  validateBacklogConfig(projectJson, projectConfig);
  normalizeRawSlotSelection(projectJson.slot_selection, projectConfig);
  parsePrivacyTier(projectJson.privacy_tier, `${projectConfig}: privacy_tier`);
  parseAutoFailover(projectJson.auto_failover, `${projectConfig}: auto_failover`);
  validateRoadmapConfig(projectJson, projectConfig);
  const debrief = normalizeRawProjectDebrief(projectJson.debrief, projectConfig);
  validateScriptedConfig(projectJson, projectConfig);
  validateEvalHarnessesConfig(projectJson, projectConfig);
  resolveApprovalPolicy(projectJson.approvalPolicy);
  validateReviewConfig(projectJson, projectConfig);
  validatePublicationReviewConfig(projectJson, projectConfig);
  validatePrepareConfig(projectJson, projectConfig);
  parseProjectComputerUse(projectJson.computer_use, `${projectConfig}: computer_use`);
  validateRuntimeCapabilitiesConfig(projectJson, projectConfig);
  parseIsolationPolicies(projectJson.isolation_policies, projectConfig);
  validateCommandEnvConfig(projectJson, projectConfig);
  validateExecutionTemplatesConfig(projectJson, projectConfig);
  validateRequiredSkillsConfig(projectJson, projectConfig);
  if (
    projectJson.default_domain !== undefined &&
    (typeof projectJson.default_domain !== 'string' ||
      !isValidDomainName(projectJson.default_domain))
  ) {
    throw new Error(`${projectConfig}: default_domain must be a valid domain`);
  }
  normalizeRawStaticReview(projectJson.static_review, projectConfig, projectJson.reference_repos);
  normalizeProjectWorkflowDefaults(projectJson.workflow_defaults);
  if (projectJson.qa !== undefined) validateQaConfig(projectJson.qa);
  return { debrief };
}

function resolveProjectPaths(
  projectJson: RawProjectJson,
  projectConfig: string,
): { runtimeDir: string; artifactDir: string; recipeDir: string } {
  const runtimeDir = resolveProjectRuntimeDirName(projectJson);
  const artifactDir = projectJson.paths?.artifact_dir || '.task';
  // The schema documents recipe_dir's default as "{{runtime_dir}}/recipes" —
  // resolve that reference here so a config using the documented form works.
  const recipeDir = (projectJson.paths?.recipe_dir || `${runtimeDir}/recipes`)
    .replaceAll('{{runtime_dir}}', literalReplacement(runtimeDir))
    .replaceAll('{{RUNTIME_DIR}}', literalReplacement(runtimeDir));
  // Path values are substituted verbatim into hooks, task files, and prompts —
  // any other {{...}} token here would ship raw to a worker (same rule as
  // resource values).
  for (const [field, dir] of Object.entries({
    'paths.runtime_dir': runtimeDir,
    'paths.artifact_dir': artifactDir,
    'paths.recipe_dir': recipeDir,
  })) {
    if (/\{\{[^{}\n]+\}\}/.test(dir)) {
      throw new Error(
        `${field} in ${projectConfig} must not contain template placeholders: ${dir}`,
      );
    }
  }
  return { runtimeDir, artifactDir, recipeDir };
}

export async function loadProjectVars(projectName: string): Promise<ProjectVars> {
  const sourceContext = await projectSourceContext(projectName);
  const packRoot = sourceContext
    ? resolveSourceBinding(sourceContext.pack, sourceContext.materialization).root
    : path.join(currentProjectsDir(), projectName);
  const source = `${packRoot}\0${sourceContext?.materialization.lock.digest ?? 'legacy'}`;
  const projectConfig = path.join(packRoot, 'project.json');
  const projectFixturesDir = path.join(packRoot, 'fixtures');
  const projectTemplatesDir = path.join(packRoot, 'templates');

  let projectJson: RawProjectJson;
  let document: unknown;
  let settings: SourceRuntimeSettings | undefined;
  try {
    document = await readJsonFile(projectConfig);
    settings = (await usesRuntimeSettings(projectName))
      ? await readSourceRuntimeSettings(projectName)
      : undefined;
    const cached = projectVarsCache.get(projectName);
    if (
      cached &&
      cached.source === source &&
      cached.document === document &&
      cached.settings === settings
    ) {
      return { ...cached.value, sourceContext };
    }
    // The cached document is shared and frozen: settings merge into a shallow copy of it.
    // As JSON.parse's result was before: the validators below check its fields.
    projectJson = (
      document === null || typeof document !== 'object' ? document : { ...document }
    ) as RawProjectJson;
    if (settings) Object.assign(projectJson, settings);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Project config not found: ${projectConfig}`);
    }
    // A malformed or unreadable config is a real error, not an absent one —
    // surface it rather than masking it as "not found" (no-swallowed-exceptions).
    throw new Error(`Failed to read project config ${projectConfig}: ${(err as Error).message}`);
  }

  const { debrief } = validateProjectConfigSections(projectJson, projectConfig);
  const { runtimeDir, artifactDir, recipeDir } = resolveProjectPaths(projectJson, projectConfig);
  const roadmap = normalizeRawProjectRoadmap(projectJson.roadmap);

  const value: ProjectVars = {
    sourceContext,
    projectName,
    projectConfig,
    projectFixturesDir,
    projectTemplatesDir,
    // Every later call with this version gets the same document: freeze it so a write throws.
    projectJson: deepFreeze(projectJson),
    ...(roadmap ? { roadmap: deepFreeze(roadmap) } : {}),
    ...(debrief ? { debrief: deepFreeze(debrief) } : {}),
    runtimeDir,
    artifactDir,
    recipeDir,
  };
  projectVarsCache.set(projectName, { source, document, settings, value });
  return value;
}

/** Project runtime dir for runner observability and hook installs (defaults to `.agent`). */
export async function resolveProjectRuntimeDir(project?: string | null): Promise<string> {
  if (!project?.trim()) return '.agent';
  try {
    const pv = await loadProjectVars(project);
    return pv.runtimeDir || '.agent';
  } catch {
    return '.agent';
  }
}
