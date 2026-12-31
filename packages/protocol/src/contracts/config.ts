import type { ProjectVisualClaimReviewPolicy } from '../recipe/claim-reviews.js';
import { isRecord } from '../recipe/common.js';
import { normalizeRecipeRef } from '../recipe/workflow.js';
import { isContainedSourceEntry } from '../sources/validation.js';

import type { SafetyTier } from './agents.js';
import type { ProjectBacklogConfig } from './backlog.js';
import type { FailureCategory } from './chat.js';
import type { ProjectExecutionTemplatesConfig } from './execution-templates.js';
import { invalidRecipeLibraryRoutingField } from './knowledge-destination.js';
import type { PoolRegistration } from './node-enrollment.js';
import type {
  PRExecutionProfile,
  PRSlotExecutionProfile,
  PRWorkspaceExecutionProfile,
} from './pr-monitoring.js';
import type { PRReviewOptions } from './pr-rules.js';
import {
  assertProviderPackages,
  assertRevisionPin,
  type ProjectRecipeLibrary,
  type ProjectRecipeProvider,
} from './recipe-sources.js';
import type { ResourceDefinition, SlotActionDefinition } from './resources.js';
import type { FlowType, ReviewSelection } from './runs.js';
import type { ProjectRuntimeCapabilitiesConfig } from './runtime-capabilities.js';
import type { SlotFixtureOverrides, SlotTemplateVars } from './slot-overrides.js';
import type { PoolSlotMode } from './slots.js';
import type { TaskSchema } from './task.js';
import { isTaskDebriefPromptRelativePath } from './task-debrief.js';

export type { ProjectRecipeLibrary, ProjectRecipeProvider } from './recipe-sources.js';

// ─── Config ───

export interface PRWorkflowPolicy {
  execution?: PRExecutionProfile;
  review?: PRReviewOptions;
}

/** Farm placement defaults are separate from skill-owned QA profiles. */
export interface ProjectWorkflowDefaults {
  'review-pr'?: { execution?: PRWorkspaceExecutionProfile; review?: PRReviewOptions };
  qa?: { execution?: PRSlotExecutionProfile; review?: PRReviewOptions };
}

export type PRWorkflowDefaultSource = 'request' | 'rule' | 'repository' | 'team' | 'farm';
export interface PRWorkflowDefaultSources {
  execution: PRWorkflowDefaultSource | null;
  review: PRWorkflowDefaultSource | 'built-in';
  /** Omitted on historical records created before publication defaults. */
  publication?: PRWorkflowDefaultSource | 'built-in';
}

export interface PoolConfig {
  machine: string;
  project: string;
  platform: string;
  os: string;
  host: string;
  sshUser: string;
  tmuxWorkers?: TmuxWorkerFilterConfig;
  /** Static review capacity without slots; omitted uses a host-memory default, 0 disables. */
  reviewWorkspaces?: { maxConcurrent: number };
  allowedRoots?: string[];
  /** A member's own machine: reached only through its node connection, and never for farm work. */
  registration?: PoolRegistration;
  /** Automatic slot selection policy; omitted keeps priority 0 and no run cap. */
  dispatch?: MachineDispatchPolicy;
  /** What runs may do with this Mac's screen (ADR-090); absent is `off`. */
  computerUse?: { policy: import('./computer-use.js').ComputerUsePolicy };
  slots: Array<{
    id: string;
    enabled: boolean;
    mode: PoolSlotMode;
    project: string;
    repo: string;
    session: string;
    /** The app this slot is prepared for, when its project declares several. */
    app?: string;
    resources?: Record<string, Record<string, string | number | boolean>>;
    /** Fixture destination to the configured override path (never the file's content). */
    fixtureOverrides?: SlotFixtureOverrides;
    vars?: SlotTemplateVars;
  }>;
}

/** How automatic slot selection treats one machine (`pool/<machine>.json`). */
export interface MachineDispatchPolicy {
  /** Lower fills first; machines without one rank as 0. */
  dispatchPriority?: number;
  /** Most busy slots automatic selection keeps on this machine; omitted is unlimited. */
  maxConcurrentRuns?: number;
}

export interface TmuxWorkerFilterRule {
  nodeId?: string;
  session?: string;
  target?: string;
  windowName?: string;
  pane?: string;
  paneId?: string;
  title?: string;
  cwd?: string;
  command?: string;
  linkedSlotId?: string;
  linkedRunId?: string;
  linkedFamilyId?: string;
}

export interface TmuxWorkerFilterConfig {
  include?: TmuxWorkerFilterRule[];
  exclude?: TmuxWorkerFilterRule[];
}

export interface ProjectAutoRecoveryConfig {
  enabled?: boolean;
  maxAttempts?: number;
  allowedSteps?: string[];
  allowedCategories?: FailureCategory[];
  disabledPatterns?: string[];
  llm?: { enabled?: boolean; dailyUsdCap?: number; timeoutMs?: number };
}

export interface ProjectPublicationReviewFlowConfig {
  minimumReviews?: number;
}

/** The command starts and stops its own runtime, so dispatch does not boot the slot's. */
export type ScriptedCommandRuntime = 'self-managed';

export function isScriptedCommandRuntime(value: unknown): value is ScriptedCommandRuntime {
  return value === 'self-managed';
}

export interface ProjectScriptedCommandConfig {
  command: string;
  timeoutMs?: number;
  cwd?: string;
  runtime?: ScriptedCommandRuntime;
}

export interface ProjectScriptedConfig {
  commands?: Record<string, ProjectScriptedCommandConfig>;
}

export interface ProjectRoadmapConfig {
  /** Inline project-specific roadmap refinement prompt template. */
  refinementPrompt?: string;
  /** Markdown prompt template path, absolute or relative to projects/<project>/. */
  refinementPromptPath?: string;
  /** Default runner id for roadmap refinement sessions. */
  runner?: string;
  /** Default model for roadmap refinement sessions. */
  model?: string;
  /** Optional command template launched for refinement. Supports {{runner}}, {{model}}, {{prompt_path}}, and {{item_file}}. */
  runnerCommand?: string;
  /** Optional executable prefix for Farmslot CLI commands, e.g. `farmslot`, `yarn workspace @farmslot/cli farmslot`, or `yarn dlx ... farmslot`. */
  farmslotCommand?: string;
}

// ─── Prepare profiles (ADR-037) ───

/**
 * Optional cost phases a prepare profile may select. Safety invariants (ssh
 * reachability, device existence, tmux session, prepare sentinel, origin/HEAD
 * guard) always run and are not part of this set.
 */
export const PREPARE_PHASES = ['git', 'fixtures', 'deps', 'preflight', 'health'] as const;
export type PreparePhase = (typeof PREPARE_PHASES)[number];

/**
 * Framework-owned precondition checks a profile may require before its cheap
 * path is valid. Each name binds to existing project hooks/sentinels:
 * deps_current → lockfile-hash sentinel, dev_server_up → dev_server_check
 * hook, health_ok → health_check + ready_indicator pipeline,
 * artifact_available → artifact_check hook (a fast, seconds-scale probe that
 * reports whether the profile's prebuilt artifact could be resolved; failure
 * walks the profile's fallback), required_skills_present → every file the
 * pack's `required_skills` rules name exists in the checkout (release clears the
 * farm-owned paths that hold them and the deps phase restores them, so a profile
 * that skips deps falls back to one that does rather than dispatching a run task
 * init would refuse).
 */
export const PREPARE_REQUIREMENTS = [
  'deps_current',
  'dev_server_up',
  'health_ok',
  'artifact_available',
  'required_skills_present',
] as const;
export type PrepareRequirement = (typeof PREPARE_REQUIREMENTS)[number];

/**
 * What a profile listed in `pinnedProfiles` installs for a pinned comparison run:
 * `runway`, a prebuilt Runway artifact of the run's start commit; `source`, a build
 * of the checked-out commit.
 */
export const PREPARE_PINNED_KINDS = ['runway', 'source'] as const;
export type PreparePinnedKind = (typeof PREPARE_PINNED_KINDS)[number];

export interface PrepareProfileConfig {
  /** Operator-facing label for wizard/CLI listings. */
  label?: string;
  /** Longer operator-facing help text for tooltips/docs. */
  description?: string;
  phases: PreparePhase[];
  /** Per-profile hook overrides; unlisted hooks resolve from the project's top-level hooks. */
  hooks?: Record<string, string>;
  requires?: PrepareRequirement[];
  /** Profile to run instead when any `requires` check fails. Required when `requires` is non-empty. */
  fallback?: string;
  /** Declared by every profile `pinnedProfiles` lists. */
  pinnedKind?: PreparePinnedKind;
}

export interface ProjectPrepareConfig {
  /** Lightweight default used when no profile is explicitly selected. */
  core?: PrepareProfileConfig;
  /** Legacy profile operators may explicitly select during migration. */
  compatibilityProfile?: string;
  /** Legacy default used only when `core` is absent. */
  default?: string;
  profiles?: Record<string, PrepareProfileConfig>;
  /**
   * Profiles a pinned comparison run (a comparison run with a `startRef`) may
   * prepare with: one list for every platform, or one per platform. The first
   * entry is the default, an explicit choice must be listed, and selection never
   * walks a fallback.
   */
  pinnedProfiles?: string[] | Record<string, string[]>;
}

function normalizeRecipeDomain(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

/**
 * Whether a declared `recipe.libraries[]` entry applies to the active domain.
 * Omitted or empty `domains` applies to every domain; otherwise requires a
 * case-insensitive trimmed match against `activeDomain`.
 */
export function libraryAppliesToDomain(
  library: Pick<ProjectRecipeLibrary, 'domains'>,
  activeDomain: string | undefined,
): boolean {
  const domains = library.domains;
  if (!domains || domains.length === 0) return true;
  const normalizedActive = normalizeRecipeDomain(activeDomain);
  if (!normalizedActive) return false;
  return domains.some((domain) => normalizeRecipeDomain(domain) === normalizedActive);
}

export interface ProjectRecipeCheck {
  recipe: string;
  params?: Record<string, unknown>;
}

export interface ProjectRecipeConfig {
  provider: ProjectRecipeProvider;
  /** Runtime capability held by hosted full-run recording commands, including fixture setup. */
  recordingCapability?: string;
  libraries?: ProjectRecipeLibrary[];
  checks?: ProjectRecipeCheck[];
  adapter?: string;
  app?: string;
  domain?: string;
  template?: string;
  manifest?: string;
  viewer?: ProjectRecipeViewerConfig;
}

/** The local run evidence viewer (ADR-062 Amendment 23). */
export interface ProjectRecipeViewerConfig {
  /** False turns off the view link a run prints when it ends. Default true. */
  link?: boolean;
  /** Project-relative module exporting a run evidence page template. */
  template?: string;
}

/**
 * The app a project binds when neither the run nor the slot names one: `recipe.app`, else
 * its only declared app. Task initialization's recipe binding falls back the same way.
 */
export function projectDefaultApp(project: {
  recipe?: Pick<ProjectRecipeConfig, 'app'>;
  apps?: readonly string[];
}): string | undefined {
  return project.recipe?.app ?? (project.apps?.length === 1 ? project.apps[0] : undefined);
}

/** Validate recipe metadata before resolving or importing any executable source. */
export function validateProjectRecipeConfig(value: unknown): asserts value is ProjectRecipeConfig {
  const record = isRecord;
  const string = (entry: unknown): entry is string =>
    typeof entry === 'string' && entry.trim().length > 0;
  const fail = (field: string, code = 'PROJECT_RECIPE_INVALID'): never => {
    throw Object.assign(new Error(`recipe.${field} is invalid`), { code });
  };
  const root = (entry: unknown): boolean =>
    record(entry) &&
    ((typeof entry.env === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]*$/u.test(entry.env) &&
      entry.projectPath === undefined) ||
      (string(entry.projectPath) && entry.env === undefined) ||
      (string(entry.sourceId) &&
        string(entry.entry) &&
        isContainedSourceEntry(entry.entry) &&
        Object.keys(entry).every((key) => key === 'sourceId' || key === 'entry')));
  if (!record(value)) return fail('declaration');
  if (!record(value.provider) || !string(value.provider.module)) return fail('provider.module');
  if (value.provider.root !== undefined && !root(value.provider.root)) fail('provider.root');
  assertProviderPackages(value.provider, fail, string);
  assertRevisionPin(value.provider, 'provider', fail);
  for (const field of ['adapter', 'app', 'domain', 'template', 'manifest', 'recordingCapability']) {
    if (value[field] !== undefined && !string(value[field])) fail(field);
  }
  if (
    value.recordingCapability !== undefined &&
    (typeof value.recordingCapability !== 'string' ||
      !/^[a-z][a-z0-9.-]*$/.test(value.recordingCapability))
  )
    fail('recordingCapability');
  if (value.viewer !== undefined) {
    if (
      !record(value.viewer) ||
      Object.keys(value.viewer).some((key) => key !== 'link' && key !== 'template')
    )
      fail('viewer');
    else if (value.viewer.link !== undefined && typeof value.viewer.link !== 'boolean')
      fail('viewer.link');
    else if (value.viewer.template !== undefined && !string(value.viewer.template))
      fail('viewer.template');
  }
  if (value.checks !== undefined) {
    if (!Array.isArray(value.checks) || value.checks.length === 0) return fail('checks');
    const refs = new Set<string>();
    const jsonValue = (entry: unknown): boolean => {
      if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return true;
      if (typeof entry === 'number') return Number.isFinite(entry);
      if (Array.isArray(entry)) return entry.every(jsonValue);
      return record(entry) && Object.values(entry).every(jsonValue);
    };
    value.checks.forEach((entry: unknown, index: number) => {
      const field = `checks[${index}]`;
      if (!record(entry) || Object.keys(entry).some((key) => !['recipe', 'params'].includes(key))) {
        return fail(field);
      }
      if (!string(entry.recipe)) return fail(`${field}.recipe`);
      const ref = normalizeRecipeRef(entry.recipe);
      if (
        !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/u.test(ref) ||
        ref.endsWith('.json') ||
        refs.has(ref)
      )
        return fail(`${field}.recipe`);
      refs.add(ref);
      if (entry.params !== undefined && (!record(entry.params) || !jsonValue(entry.params))) {
        fail(`${field}.params`);
      }
    });
  }
  if (value.libraries !== undefined) {
    if (!Array.isArray(value.libraries)) return fail('libraries');
    const names = new Set<string>();
    value.libraries.forEach((library: unknown, index: number) => {
      if (!record(library)) return fail(`libraries[${index}]`);
      for (const field of ['name', 'owner']) {
        if (!string(library[field]))
          fail(
            `libraries[${index}].${field}`,
            field === 'owner' ? 'LIBRARY_OWNER_MISSING' : undefined,
          );
      }
      if (!string(library.source) && !root(library.source)) fail(`libraries[${index}].source`);
      assertRevisionPin(library, `libraries[${index}]`, fail);
      const invalidRoutingField = invalidRecipeLibraryRoutingField(library);
      if (invalidRoutingField) fail(`libraries[${index}].${invalidRoutingField}`);
      const name = library.name as string;
      if (names.has(name)) fail(`libraries[${index}].name, duplicate ${name}`);
      names.add(name);
    });
  }
}

/**
 * project.json `slot_selection.physical_devices` (ADR-054 amendment, 2026-10-31).
 * `on-request` keeps automatic selection off physical device slots unless the run
 * requests a capability or an operator pins the slot. Absent means `any`.
 */
export type PhysicalDeviceSlotPolicy = 'any' | 'on-request';

export const PHYSICAL_DEVICE_SLOT_POLICIES: readonly PhysicalDeviceSlotPolicy[] = [
  'any',
  'on-request',
];

export interface ProjectSlotSelectionConfig {
  physicalDevices: PhysicalDeviceSlotPolicy;
}

export interface ProjectDebriefConfig {
  /** Project-relative Markdown debrief prompt path under projects/<project>/. */
  promptFile?: string;
  /** When true, ask the debrief prompt on clean runs with zero checklist observations. */
  askOnClean?: boolean;
}

export function parseProjectDebriefConfig(
  raw: unknown,
  configLabel = 'project.json',
): ProjectDebriefConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${configLabel}: debrief must be an object`);
  }
  const record = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => key !== 'prompt_file' && key !== 'ask_on_clean',
  );
  if (unknownKeys.length > 0) {
    throw new Error(`${configLabel}: unknown debrief key(s): ${unknownKeys.join(', ')}`);
  }
  const promptFile = record.prompt_file;
  if (promptFile !== undefined && !isTaskDebriefPromptRelativePath(promptFile)) {
    throw new Error(
      `${configLabel}: debrief.prompt_file must be a project-relative .md path without traversal`,
    );
  }
  const askOnClean = record.ask_on_clean;
  if (askOnClean !== undefined && typeof askOnClean !== 'boolean') {
    throw new Error(`${configLabel}: debrief.ask_on_clean must be a boolean`);
  }
  if (promptFile === undefined && askOnClean === undefined) return undefined;
  return {
    ...(promptFile !== undefined ? { promptFile } : {}),
    ...(askOnClean !== undefined ? { askOnClean } : {}),
  };
}

export interface ProjectConfig {
  name: string;
  repoUrl: string;
  defaultBranch: string;
  /** Linked-worktree idle branch template (e.g. wt/{{session}}). See ADR-042. */
  slotTrackingBranch?: string;
  /** Automatic slot selection policy; absent selects any slot (`physicalDevices: 'any'`). */
  slotSelection?: ProjectSlotSelectionConfig;
  /** Operator/docs hint for worktree sandboxes. Stale/idle inference uses fleet-probed linkedWorktree on SlotStatus, not this path. */
  worktreeBase?: string;
  apps?: string[];
  recipe?: ProjectRecipeConfig;
  visualClaimReview?: ProjectVisualClaimReviewPolicy;
  paths: { runtimeDir: string; artifactDir: string };
  defaults: Record<string, { runner: string; model: string; effort?: string }>;
  /** Absolute review picker defaults configured by the project. */
  review?: Partial<ReviewSelection>;
  defaultLeadRunMode?: 'interactive'; // dev runs a lead creates without a mode (ADR-088)
  workflowDefaults?: ProjectWorkflowDefaults;
  hooks: Record<string, string | Record<string, string>>;
  health: Record<string, string>;
  ci: {
    repo: string;
    /** Portable local command used by declared CI-parity checklist steps. */
    localCheck?: string;
    prLabels?: string[];
    prTitleSuffix?: string;
    watchChecks: string[];
    checkGroups: ProjectCICheckGroup[];
    botPatterns: Array<{
      author: string;
      label: string;
      defaultAction: 'nudge_worker' | 'alert_only';
      actions?: Array<{ bodyMatch: string; action: 'nudge_worker' | 'alert_only'; label?: string }>;
    }>;
  };
  jira: {
    project: string; // e.g. "TAT" — Jira key prefix
    base_url?: string;
    email_env?: string;
    api_token_env?: string;
  };
  // Project-level safety-tier policy (ADR-023 §3), applied at run create time when neither the
  // dispatch params nor a parent run sets a tier. Unset → runner's intrinsic 'sandboxed' fallback.
  defaultSafetyTier?: SafetyTier;
  privacyTier?: import('./privacy-tier.js').PrivacyTier;
  resources?: Record<string, ResourceDefinition>;
  slotActions?: Record<string, SlotActionDefinition>;
  models?: {
    provider?: string; // default LLM provider (e.g. "anthropic", "openai")
    default_model?: string; // default model (e.g. "haiku", "gpt-4o-mini")
    api_key_env?: string; // env var override for API key
  };
  webhooks?: {
    github_secret?: string; // HMAC secret for GitHub webhook validation
    jira_secret?: string; // token for Jira webhook validation
    github_principal_id?: string; // stored admin service principal responsible for GitHub work
    jira_principal_id?: string; // stored admin service principal responsible for Jira work
    auto_dispatch?: boolean; // default true
    allow_fork_prs?: boolean; // default false; opt in to legacy auto-dispatch for external fork PRs
  };
  ci_watch?: {
    poll_interval_s?: number; // default 60
    max_hold_min?: number; // default 120
    max_total_hold_min?: number; // absolute cap across progress resets
    auto_dispatch?: {
      test_failures?: boolean; // default true
      merge_conflicts?: boolean; // default true
      bot_comments?: boolean; // default true
    };
  };
  auto_recycle?: import('./slot-upkeep.js').ProjectAutoRecycleConfig;
  publicationReview?: Partial<Record<'fix-bug' | 'dev', ProjectPublicationReviewFlowConfig>>;
  autoRecovery?: ProjectAutoRecoveryConfig;
  backlog?: ProjectBacklogConfig;
  roadmap?: ProjectRoadmapConfig;
  debrief?: ProjectDebriefConfig;
  prepare?: ProjectPrepareConfig;
  /** ADR-039 Amendment 10: false opts the project out of training traces (default true). */
  traces?: { enabled: boolean };
  /** ADR-078 per-project off-slot PR repair resource guardrails and structured check-tier rules. */
  prRepair?: import('./pr-monitoring.js').PRRepairResourceGuardrails;
  /** Canonical static-review template and compatible frozen fixture guidance. */
  staticReview?: {
    templateId?: string;
    instructionFiles?: string[];
    /** ADR-0073 Amendment 1: the review rule pack, a project-fixture file frozen into the review handoff. */
    rulePack?: import('./required-skills.js').RequiredSkillReview;
    domain?: string;
    support?: import('./review-workspace.js').ReviewWorkspaceSupportConfig;
    workspace?: import('./review-workspace.js').ReviewWorkspacePolicy;
  };
  /** Project-owned resources that may be leased after core prepare. */
  runtimeCapabilities?: ProjectRuntimeCapabilitiesConfig;
  /** Apps and tools a recipe may drive on a Mac, by profile id (ADR-090). */
  computerUse?: import('./computer-use.js').ProjectComputerUseConfig;
  /** Project-owned non-LLM commands addressable by scripted.commandRef. */
  scripted?: ProjectScriptedConfig;
  /** When true, UI may offer slow playback and gateway appends --slow to recipe_run. */
  recipeRunSupportsPlaybackSlow?: boolean;
  /** When true, UI may offer video recording and gateway appends --record-video=full-run to recipe_run. */
  recipeRunSupportsVideoRecording?: boolean;
  /** Optional shared execution-template sources and deterministic defaults. */
  executionTemplates?: ProjectExecutionTemplatesConfig;
  /** Thin farm-owned presets selecting shared validation skills and inputs. */
  qa?: import('./qa.js').ProjectQaConfig;
}

export interface ProjectCICheckGroup {
  name: string;
  match: string;
  matchMode: 'exact' | 'includes' | 'regex';
  aggregate: 'all' | 'any' | 'latest';
}

export interface WorkerTemplateOption {
  flowType: FlowType;
  fileName: string;
  variant?: string | null;
  label: string;
  isDefault: boolean;
}

export interface TemplatePreview {
  flowType: string;
  fileName: string;
  schema: TaskSchema;
  placeholders: string[];
  rawMarkdown: string;
}

export interface SlotConfigUpdate {
  enabled?: boolean;
  mode?: PoolSlotMode;
  /** Replaces the slot's `fixture_overrides`; an empty map removes the field. */
  fixtureOverrides?: SlotFixtureOverrides;
  /** Replaces the slot's `vars`; an empty map removes the field. */
  vars?: SlotTemplateVars;
  /** Optional optimistic concurrency guard checked inside the pool save queue before replacing `fixture_overrides`. */
  expectedFixtureOverrides?: SlotFixtureOverrides;
  /** Optional optimistic concurrency guard checked inside the pool save queue before replacing `vars`. */
  expectedVars?: SlotTemplateVars;
}
