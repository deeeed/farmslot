// core/config.ts — Slot/pool/project config loading
// TypeScript port of lib/slot-common.sh: resolve_slot, load_slot_vars, load_project_config, get_project_field
import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  assertSourceEntry,
  deepFreeze,
  DEFAULT_TASK_DIR,
  FAILURE_CATEGORIES,
  type FlowType,
  HOST_PRESSURE_ADMISSION_MODES,
  type HostPressureAdmissionMode,
  isReservedSlotVarName,
  isReviewMode,
  isRuntimeCapabilityClaimScope,
  isScriptedCommandRuntime,
  isValidDomainName,
  type MachineDispatchPolicy,
  normalizeProjectWorkflowDefaults,
  parseProjectDebriefConfig,
  parseRequiredSkillsConfig,
  parseReviewRuleDeclaration,
  PHYSICAL_DEVICE_SLOT_POLICIES,
  type PhysicalDeviceSlotPolicy,
  type PoolSlotMode,
  PREPARE_PHASES,
  PREPARE_PINNED_KINDS,
  PREPARE_REQUIREMENTS,
  type PreparePhase,
  type PrepareRequirement,
  type ProjectConfig,
  type ProjectExecutionTemplatesConfig,
  type ProjectHostPressureAdmissionConfig,
  type ProjectQaConfig,
  type ProjectSlotSelectionConfig,
  type ProjectWorkflowDefaults,
  type RequiredSkillsConfig,
  type ReviewMode,
  type ReviewWorkspaceSupportConfig,
  RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS,
  RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS,
  type RuntimeCapabilityAffectedOwnership,
  type RuntimeCapabilityAffectedReleaseEffect,
  type SlotActionDefinition,
  type SlotFixtureOverrides,
  slotFixtureOverridesProblems,
  type SlotTemplateVars,
  slotTemplateVarsProblems,
  validateQaConfig,
} from '@farmslot/protocol';
import {
  type FarmLayout,
  listProjectTaskRoots,
  orchestratorTaskRoot,
  type ProjectTaskRoot,
} from '@farmslot/protocol/node/farm-layout';
import { currentFarmPaths, type NodeFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  findSlotByRepo,
  isIgnoredPoolFile,
  type PoolFileEntry,
  readPoolFiles,
} from '@farmslot/protocol/node/slot-by-repo';
import {
  resolveApprovalPolicy,
  type ReviewApprovalPolicy,
} from '@farmslot/protocol/review-approval-policy.cjs';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { SlotConfigError } from './error.js';
import { referenceRepoKeysIn, referenceRepoPlaceholder } from './hooks.js';
import { readJsonFile } from './json-file-cache.js';
import { machinePoolFileName, resolveMachinePoolEntry } from './machine-pool.js';
import { parseProjectOwnedPaths, type ProjectOwnedPath } from './owned-paths.js';
import { farmslotRoot } from './repo-root.js';
import {
  type ProjectSourceContext,
  projectSourceContext,
  resolveSourceBinding,
} from './source-binding.js';
import {
  readSourceRuntimeSettings,
  type SourceRuntimeSettings,
  usesRuntimeSettings,
} from './source-runtime-settings.js';

function currentPoolDir(): string {
  return currentFarmPaths('gateway').pool;
}
function currentProjectsDir(): string {
  return currentFarmPaths('gateway').projects;
}
function currentFarmLayout(): FarmLayout {
  return { farmslotRoot: farmslotRoot(), projectsDir: currentProjectsDir() };
}
const PROJECT_CONFIG_NOT_FOUND_PREFIX = 'Project config not found:';

export function isMissingProjectConfigError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith(PROJECT_CONFIG_NOT_FOUND_PREFIX);
}

// The pool-file filter every loader shares with the reverse lookup.
export { isIgnoredPoolFile };

// Browser/CDP resources are consumed by Node's standards-compliant fetch in the
// recipe harness and downstream project recipe runners. The Fetch standard blocks these
// ports before any network request is attempted; using one makes a live browser
// look like "zero CDP targets" to downstream readiness checks.
const FETCH_FORBIDDEN_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);

export function isHttpFetchForbiddenPort(port: number): boolean {
  return FETCH_FORBIDDEN_PORTS.has(port);
}

function assertFetchCompatibleCdpPort(slotId: string, rawPort: string): void {
  const cdpPort = Number(rawPort);
  if (!Number.isInteger(cdpPort) || cdpPort <= 0 || cdpPort > 65_535) {
    throw new Error(`Invalid cdp_port '${rawPort}' in slot ${slotId}`);
  }
  if (isHttpFetchForbiddenPort(cdpPort)) {
    throw new Error(
      `Invalid cdp_port ${cdpPort} in slot ${slotId}: this port is blocked by standards-compliant ` +
        'fetch clients used by CDP readiness checks. Use a non-forbidden port such as 7666.',
    );
  }
}

// ─── Raw pool JSON shape ───

export interface RawPoolJson {
  machine: string;
  project: string;
  platform: string;
  os: string;
  host: string;
  ssh_user: string;
  android_home?: string;
  claude_path?: string;
  codex_path?: string;
  opencode_path?: string;
  cursor_path?: string;
  grok_path?: string;
  pi_path?: string;
  antigravity_path?: string;
  dispatch_cmd?: string;
  recycle_cmd?: string;
  /** Default domain overlay for dispatches from this machine; slot- and task-level domain override it. */
  domain?: string;
  /**
   * Environment the gateway exports into every shell it runs on this machine:
   * runner launches and reloads, prepare hooks, recipe runs. Wins over the
   * project's command_env. Machine-specific tool locations live here (for
   * example a project harness binary), never in project.json.
   */
  env?: Record<string, string>;
  /** Opt in to static reviews on this machine without occupying slots. */
  review_workspaces?: { max_concurrent: number };
  /** Automatic slot selection fills machines with a lower value first; omitted is 0. */
  dispatch_priority?: number;
  /** Most busy slots automatic slot selection keeps on this machine; omitted is no cap. */
  max_concurrent_runs?: number;
  slots: RawPoolSlot[];
}

/** Reject a malformed dispatch policy instead of silently ranking or capping by it. */
export function normalizeRawMachineDispatch(
  raw: { readonly dispatch_priority?: unknown; readonly max_concurrent_runs?: unknown },
  poolConfig: string,
): MachineDispatchPolicy | undefined {
  const { dispatch_priority: priority, max_concurrent_runs: cap } = raw;
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isSafeInteger(priority))) {
    throw new Error(`${poolConfig}: dispatch_priority must be an integer`);
  }
  if (cap !== undefined && (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap <= 0)) {
    throw new Error(`${poolConfig}: max_concurrent_runs must be a positive integer`);
  }
  if (priority === undefined && cap === undefined) return undefined;
  return {
    ...(priority !== undefined ? { dispatchPriority: priority } : {}),
    ...(cap !== undefined ? { maxConcurrentRuns: cap } : {}),
  };
}

/** Reject malformed opt-in capacity before exposing it to admission. */
export function normalizeRawReviewWorkspaces(
  raw: unknown,
  poolConfig: string,
): import('@farmslot/protocol').PoolConfig['reviewWorkspaces'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${poolConfig}: review_workspaces must be an object`);
  }
  const config = raw as Record<string, unknown>;
  if (Object.keys(config).some((key) => key !== 'max_concurrent')) {
    throw new Error(`${poolConfig}: review_workspaces only accepts max_concurrent`);
  }
  if (
    typeof config.max_concurrent !== 'number' ||
    !Number.isSafeInteger(config.max_concurrent) ||
    config.max_concurrent <= 0
  ) {
    throw new Error(`${poolConfig}: review_workspaces.max_concurrent must be a positive integer`);
  }
  return { maxConcurrent: config.max_concurrent };
}

export interface RawPoolSlot {
  id: string;
  enabled?: boolean;
  mode?: PoolSlotMode;
  project?: string;
  platform?: string;
  repo: string;
  session: string;
  branch?: string;
  app?: string;
  /** Default domain overlay for this slot; task-level domain overrides it. */
  domain?: string;
  lifecycle?: string;
  agent?: string;
  task?: string | null;
  resources?: Record<string, Record<string, string | number | boolean>>;
  /** Fixture destination to this slot's source file, replacing the pack's default. */
  fixture_overrides?: SlotFixtureOverrides;
  /** Slot-level template vars; they win over project vars. */
  vars?: SlotTemplateVars;
}

/** A slot's effective mode: `enabled: false` disables it whatever `mode` says, then mode, then dispatch. */
export function effectiveSlotMode(slot: Pick<RawPoolSlot, 'mode' | 'enabled'>): PoolSlotMode {
  if (slot.enabled === false) return 'disabled';
  return slot.mode || 'dispatch';
}

// ─── Resolved slot config (mirrors bash load_slot_vars globals) ───

let nodeFarmPathsLookup: (machine: string) => NodeFarmPaths | undefined = () => undefined;
export function setNodeFarmPathsLookup(lookup: typeof nodeFarmPathsLookup): void {
  nodeFarmPathsLookup = lookup;
}
export function reportedFarmPaths(machine: string): NodeFarmPaths | undefined {
  return nodeFarmPathsLookup(machine);
}

export interface SlotVars {
  slotId: string;
  machine: string;
  platform: string;
  host: string;
  sshUser: string;
  osType: string;
  claudePath: string;
  codexPath: string;
  opencodePath: string;
  cursorPath: string;
  grokPath: string;
  piPath?: string;
  antigravityPath?: string;
  dispatchCmd: string;
  recycleCmd: string;
  repo: string;
  session: string;
  slotMode: PoolSlotMode;
  slotEnabled: boolean;
  sshTarget: string;
  remoteRepo: string;
  projectName: string;
  /** Owned runner hook directory when execution keeps observations outside the checkout. */
  runnerObservabilityDir?: string;
  /** Default task domain: slot.domain ?? pool.domain ?? the pack's default_domain; a task-level domain overrides. */
  domain?: string;
  /** Validated `pool.env`: exported into every shell the gateway runs on this machine. */
  machineEnv?: Record<string, string>;
  // Resource-derived (flattened from slot.resources)
  resourceVars: Record<string, string>;
  /** Validated slot `fixture_overrides`: fixture destination to override source path. */
  fixtureOverrides?: SlotFixtureOverrides;
  /** Validated slot `vars`, rendered as `{{name}}` after the reserved values and before project vars. */
  templateVars?: SlotTemplateVars;
}

// ─── Raw project.json shape ───

export interface RawProjectJson {
  approvalPolicy?: Partial<ReviewApprovalPolicy>;
  recipe?: ProjectConfig['recipe'];
  name?: string;
  repo_url?: string;
  primary_repo?: string;
  default_branch?: string;
  worktree_base?: string;
  slot_tracking_branch?: string;
  merge_main_strategy?: 'merge' | 'rebase';
  recipe_run_supports_playback_slow?: boolean;
  recipe_run_supports_video_recording?: boolean;
  apps?: string[];
  external?: { mock_mode?: boolean; fixtures_dir?: string };
  reference_repos?: Record<
    string,
    {
      repo_url: string;
      local_name: string;
      branch?: string;
      /**
       * A read-only codebase the worker compares against. Listed in the task inputs
       * with its revision. Without this flag the key is the slot's own second
       * checkout — a tree its own checklist installs and boots — and stays out of
       * that list, because a worker must not be told it is read-only.
       */
      read_only?: boolean;
      required_paths?: string[];
    }
  >;
  paths?: { runtime_dir?: string; artifact_dir?: string; recipe_dir?: string };
  vars?: Record<string, string>;
  node_support?: {
    paths?: string[];
  };
  command_env?: {
    unset?: string[];
    set?: Record<string, string>;
    domains?: Record<
      string,
      {
        unset?: string[];
        set?: Record<string, string>;
      }
    >;
  };
  execution_templates?: ProjectExecutionTemplatesConfig;
  qa?: ProjectQaConfig;
  workflow_defaults?: ProjectWorkflowDefaults;
  eval_harnesses?: Record<
    string,
    {
      repo_url?: string;
      path?: string;
      local_path?: string;
      default_ref?: string;
      source?: string;
    }
  >;
  defaults?: Record<string, { runner: string; model: string; effort?: string }>;
  /** Command Center diff views: which changed files count as tests. */
  diff_view?: {
    /** Extra test-file globs (gitignore-style; no slash = basename anywhere). */
    test_patterns?: string[];
    /** Set false to drop the built-in defaults and use only `test_patterns`. */
    use_default_test_patterns?: boolean;
  };
  diff_analysis?: {
    source_filter?: {
      use_defaults?: boolean;
      allowlist?: { extensions?: string[]; basenames?: string[]; patterns?: string[] };
      blocklist?: { extensions?: string[]; basenames?: string[]; patterns?: string[] };
    };
    review_input_timeout_ms?: number;
  };
  /** ADR-049 Amendment 3: pack rules selecting the one required skill set for dev and review. */
  required_skills?: RequiredSkillsConfig;
  /** Task domain when neither the run, the slot nor the pool names one. */
  default_domain?: string;
  /** ADR-039 Amendment 10: `enabled: false` opts the project out of training traces. */
  traces?: { enabled?: boolean };
  static_review?: {
    workspace?: { retention_days?: number; root?: string };
    domain?: string;
    support?: ReviewWorkspaceSupportConfig;
    /** Exact canonical execution-template catalog id for static review. */
    template_id?: string;
    /** Project-fixture files copied into a static review task as frozen reviewer guidance. */
    instruction_files?: string[];
    /** Project-fixture rule pack frozen into the review handoff (ADR-0073 Amendment 1). */
    rule_pack?: { pack: string; client: string; level: 'static' | 'full' };
  };
  hooks?: Record<string, string | Record<string, string>>;
  health?: Record<string, string>;
  monitoring?: {
    poll_interval_min?: number;
    stuck_timeout_min?: number;
    idle_timeout_min?: number;
    total_timeout_min?: number;
    max_nudges?: number;
    /**
     * Per-flow overrides keyed by FlowType (dev, fix-bug, pr-complete, …).
     * Keys are restricted to the FlowType union so a typo'd flow name fails the
     * typecheck/schema instead of silently never matching at runtime.
     * Timeout fields fall back to the top-level monitoring value (then the
     * built-in default). Turn/token budgets fall back to FLOW_USAGE_BUDGET_DEFAULTS
     * for mechanical flows (e.g. update-branch) when unset.
     */
    flows?: Partial<
      Record<
        FlowType,
        {
          total_timeout_min?: number;
          stuck_timeout_min?: number;
          /** Soft turn ceiling; monitor warns once when session turns exceed this. */
          max_turns?: number;
          /** Soft total-token ceiling; monitor warns once when session total tokens exceed this. */
          max_total_tokens?: number;
        }
      >
    >;
  };
  ci?: {
    enabled?: boolean;
    repo?: string;
    pr_labels?: string[];
    pr_title_suffix?: string;
    /** Opt in to posting the worker report and run metadata as a PR comment. Defaults to false. */
    post_worker_report_comment?: boolean;
    /** Opt in to model, cost, and token fields in formal review comments. Defaults to false. */
    include_internal_metrics_in_pr_comments?: boolean;
    default_scope?: string;
    /** Portable shell command run by the CI parity checklist step (ADR-064). */
    local_check?: string;
    watch_checks?: string[];
    check_groups?: Array<{
      name: string;
      match: string;
      match_mode?: 'exact' | 'includes' | 'regex';
      aggregate?: 'all' | 'any' | 'latest';
    }>;
    bot_patterns?: Array<{
      author: string;
      label: string;
      default_action: 'nudge_worker' | 'alert_only';
      actions?: Array<{
        body_match: string;
        action: 'nudge_worker' | 'alert_only';
        label?: string;
      }>;
    }>;
  };
  fixtures?: {
    owned_paths?: ProjectOwnedPath[];
    templates?: Array<{
      src?: string;
      dst: string;
      /** Skip silently when the resolved src is absent — for overlay fixtures (e.g. domain files) only some deployments provide. */
      optional?: boolean;
      compose?: Record<string, unknown>;
    }>;
    directories?: Array<{ src: string; dst: string; exclude?: string[]; sentinel?: string }>;
  };
  platforms?: Record<string, Record<string, string>>;
  slot_actions?: Record<string, RawSlotActionDefinition>;
  resources?: Record<
    string,
    {
      type: string;
      platform?: string;
      label: string;
      streamable?: boolean;
      controllable?: boolean;
      watch?: {
        type: string;
        path?: string;
        port?: string;
        cmd?: string;
        provider?: 'ios-simulator-inventory';
        target?: string;
        intervalMs?: number;
      };
      hooks?: Record<string, string>;
      actions?: Record<string, RawSlotActionDefinition>;
    }
  >;
  evidence_prefilter?: { mode?: 'suggest' | 'autonomous'; min_runs_for_autonomous?: number };
  auto_recovery?: {
    enabled?: boolean;
    maxAttempts?: number;
    allowedSteps?: string[];
    allowedCategories?: string[];
    disabled_patterns?: string[];
    llm?: { enabled?: boolean; dailyUsdCap?: number; timeoutMs?: number };
  };
  backlog?: {
    auto_dispatch?: { enabled?: boolean };
  };
  slot_selection?: { physical_devices?: PhysicalDeviceSlotPolicy };
  scripted?: {
    commands?: Record<
      string,
      {
        command?: string;
        timeout_ms?: number;
        timeoutMs?: number;
        cwd?: string;
        /** `self-managed`: the command runs its own runtime; dispatch boots none. */
        runtime?: string;
      }
    >;
  };
  roadmap?: {
    refinement_prompt?: string;
    refinement_prompt_path?: string;
    runner?: string;
    model?: string;
    runner_command?: string;
    farmslot_command?: string;
  };
  debrief?: {
    prompt_file?: string;
    ask_on_clean?: boolean;
  };
  prepare?: {
    core?: {
      label?: string;
      description?: string;
      phases?: string[];
      hooks?: Record<string, string>;
    };
    compatibility_profile?: string;
    default?: string;
    profiles?: Record<
      string,
      {
        label?: string;
        description?: string;
        phases?: string[];
        hooks?: Record<string, string>;
        requires?: string[];
        fallback?: string;
        pinned_kind?: string;
      }
    >;
    pinned_profiles?: string[] | Record<string, string[]>;
  };
  runtime_capabilities?: {
    providers?: Record<
      string,
      {
        label?: string;
        description?: string;
        version?: string;
        dependencies?: string[];
        share_policy?: string;
        cost?: {
          class?: string;
          resources?: Array<{
            id?: string;
            access?: string;
            kind?: string;
            scope?: string;
            capacity?: number;
            binding?: string;
          }>;
        };
        parameters?: Record<string, unknown>;
        actions?: {
          acquire?: RawRuntimeCapabilityActionRef;
          health?: RawRuntimeCapabilityActionRef;
          release?: RawRuntimeCapabilityActionRef;
        };
        affected_resources?: Array<{
          resource_id?: string;
          ownership?: string;
          release_effect?: string;
        }>;
        release_effects?: string[];
        keep_warm_ms?: number;
        retention?: Record<string, string>;
      }
    >;
    posture?: {
      defaults?: Record<string, string>;
    };
    host_pressure_admission?: {
      mode?: string;
      load1_critical_multiplier?: number;
      cpu_critical_percent?: number;
      memory_critical_percent?: number;
      disk_critical_percent?: number;
    };
  };
  recipe_timeout?: number;
  // Project-level safety-tier policy (ADR-023 §3). Applied at run create time
  // when neither the dispatch params nor a parent run supplies an explicit
  // tier. Projects running established agents on trusted machines opt into
  // 'full-auto' or 'dangerous'; fresh or audited projects leave this unset
  // to inherit the runner's intrinsic 'sandboxed' fallback.
  default_safety_tier?: 'sandboxed' | 'full-auto' | 'dangerous';
  review?: {
    enabled?: boolean;
    runner?: string;
    model?: string;
    effort?: string;
    max_retries?: number;
    review_timeout_min?: number;
    review_inactivity_timeout_min?: number;
    execution_templates?: Record<'static-code' | 'full-live', string>;
    // Initial review is cold; warm rechecks require verified retained PR provenance.
    mode?: ReviewMode;
  };
  publication_review?: Partial<
    Record<
      'fix-bug' | 'dev',
      {
        minimum_reviews?: number;
      }
    >
  >;
  jira?: {
    project?: string;
    base_url?: string;
    email_env?: string;
    api_token_env?: string;
  };
}

export interface RawSlotActionDefinition extends Omit<SlotActionDefinition, 'timeoutMs'> {
  timeoutMs?: number;
  timeout_ms?: number;
}

export type RawRuntimeCapabilityActionRef =
  | { kind?: 'resource'; resource_id?: string; action?: string }
  | { kind?: 'slot-action'; action_id?: string };

export interface ProjectVars {
  sourceContext?: ProjectSourceContext;
  projectName: string;
  projectConfig: string; // path to project.json
  projectFixturesDir: string;
  projectTemplatesDir: string;
  projectJson: RawProjectJson;
  roadmap?: ProjectConfig['roadmap'];
  debrief?: ProjectConfig['debrief'];
  runtimeDir: string;
  artifactDir: string;
  recipeDir?: string;
}

// ─── resolveSlot ───

export interface ResolvedSlot {
  pool: RawPoolJson;
  slot: RawPoolSlot;
  poolFile: string;
}

const MAX_AVAILABLE_SLOT_IDS = 20;

/** The pool files of the pool directory, as one slot lookup reads them. */
export type SlotPools = readonly PoolFileEntry<RawPoolJson>[];

/**
 * The pool files every slot lookup reads. Each read re-checks the directory and every pool file,
 * so an operation that looks up many slots reads them once and passes them to each lookup.
 */
export function readSlotPools(): SlotPools {
  try {
    return readPoolFiles<RawPoolJson>(currentPoolDir());
  } catch {
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction:
          'No pools are configured. Run `farmslot project add <pack>` to register one, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      },
    );
  }
}

export async function resolveSlot(
  slotId: string,
  pools: SlotPools = readSlotPools(),
): Promise<ResolvedSlot> {
  const availableSlotIds: string[] = [];
  for (const { file: poolFile, pool } of pools) {
    if (!Array.isArray(pool.slots)) continue;
    try {
      const slot = pool.slots.find((s) => s.id === slotId);
      if (slot) {
        return { pool, slot, poolFile };
      }
      for (const s of pool.slots) availableSlotIds.push(s.id);
    } catch {
      /* skip invalid files */
    }
  }

  throw new SlotConfigError(
    'SLOT_NOT_FOUND',
    `Slot '${slotId}' not found in any pool JSON under ${currentPoolDir()}/`,
    {
      userAction:
        availableSlotIds.length > 0
          ? 'The fleet status may be stale. Run `farmslot fleet refresh`, then `farmslot fleet status` to list live slots. Diagnose with `farmslot doctor`.'
          : 'No slots are configured in any pool. Run `farmslot project add <pack>` to register a pool, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      details: { availableSlotIds: availableSlotIds.slice(0, MAX_AVAILABLE_SLOT_IDS) },
    },
  );
}

/**
 * All slots a machine's pools declare, from the SAME pool directory every
 * other slot-config lookup uses (honors FARMSLOT_POOL_DIR). Fails closed: a
 * machine that just resolved a slot must have a pool file — its absence means
 * the callers are reading inconsistent state.
 */
export async function loadMachineSlots(machine: string): Promise<RawPoolSlot[]> {
  const entries = (await readMachinePoolFiles()).filter((entry) => entry.pool.machine === machine);
  if (entries.length === 0) throw missingMachinePool(machine);
  return entries.flatMap((entry) => entry.pool.slots);
}

/** Read machine launch settings from the same pool source as slot dispatch. */
export async function loadMachinePool(machine: string): Promise<RawPoolJson> {
  return (await loadMachinePoolEntry(machine)).pool;
}

/** Source file for the machine configuration editor, using the same authority as launch settings. */
export async function loadMachinePoolFile(machine: string): Promise<string> {
  return path.join(currentPoolDir(), (await loadMachinePoolEntry(machine)).file);
}

async function loadMachinePoolEntry(machine: string): Promise<PoolFileEntry<RawPoolJson>> {
  const files = await readMachinePoolNames();
  const canonical = files.find((file) => file === machinePoolFileName(machine));
  if (canonical) {
    const pool = resolveMachinePoolEntry(await readMachinePoolFiles([canonical]), machine);
    if (pool) return pool;
  }
  const pool = resolveMachinePoolEntry(
    await readMachinePoolFiles(files.filter((file) => file !== canonical)),
    machine,
  );
  if (pool) return pool;
  throw missingMachinePool(machine);
}

function missingMachinePool(machine: string): SlotConfigError {
  return new SlotConfigError(
    'SLOT_NOT_FOUND',
    `No pool JSON declares machine '${machine}' under ${currentPoolDir()}/`,
    { userAction: 'Run `farmslot fleet refresh` and diagnose with `farmslot doctor`.' },
  );
}

async function readMachinePoolNames(): Promise<string[]> {
  try {
    return await readdir(currentPoolDir());
  } catch {
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction: 'No pools are configured. Diagnose with `farmslot doctor`.',
      },
    );
  }
}

async function readMachinePoolFiles(files?: string[]): Promise<PoolFileEntry<RawPoolJson>[]> {
  const names = files ?? (await readMachinePoolNames());
  const entries: PoolFileEntry<RawPoolJson>[] = [];
  for (const file of names) {
    if (isIgnoredPoolFile(file)) continue;
    try {
      const content = await readFile(path.join(currentPoolDir(), file), 'utf-8');
      const pool: RawPoolJson = JSON.parse(content);
      if (!pool || typeof pool !== 'object' || Array.isArray(pool)) continue;
      entries.push({ file, pool });
    } catch {
      /* skip invalid files — same tolerance as resolveSlot */
    }
  }
  return entries;
}

// ─── resolveSlotByRepo ───
// Reverse-lookup a slot from a checkout directory (find-slot-by-cwd scripts).
// Prefers a slot on the local machine when several pools map the same path.

export async function resolveSlotByRepo(targetDir: string): Promise<ResolvedSlot> {
  const resolvedTarget = await realpath(path.resolve(targetDir)).catch((err) => {
    // Missing paths are the expected lookup miss; real IO failures must surface.
    if (
      (err as NodeJS.ErrnoException).code === 'ENOENT' ||
      (err as NodeJS.ErrnoException).code === 'ENOTDIR'
    )
      return null;
    throw err;
  });
  if (!resolvedTarget) {
    throw new SlotConfigError('REPO_DIR_NOT_FOUND', `Directory does not exist: ${targetDir}`, {
      userAction: 'Pass an existing slot checkout directory, or resolve by id instead.',
    });
  }
  let found: ResolvedSlot | null;
  try {
    found = await findSlotByRepo<RawPoolJson>(currentPoolDir(), resolvedTarget);
  } catch (err) {
    // The pool directory itself: a missing one is a configuration error.
    if ((err as NodeJS.ErrnoException).syscall !== 'scandir') throw err;
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction:
          'No pools are configured. Run `farmslot project add <pack>` to register one, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      },
    );
  }
  if (found) return found;
  throw new SlotConfigError(
    'SLOT_NOT_FOUND',
    `No slot found with repo '${resolvedTarget}' in ${currentPoolDir()}/`,
    {
      userAction:
        'Run from inside a registered slot checkout, or pass the slot id explicitly. List slots with `farmslot fleet status`.',
    },
  );
}

// ─── resolveRemoteRepo ───

export function resolveRemoteRepo(repo: string, osType: string, sshUser: string): string {
  if (repo.startsWith('/')) return repo;
  if (repo.startsWith('~')) {
    const homeDir = osType === 'darwin' ? `/Users/${sshUser}` : `/home/${sshUser}`;
    return repo.replace(/^~/, literalReplacement(homeDir));
  }
  return repo;
}

// ─── loadSlotVars ───

// The pack's `default_domain` is the last domain fallback (after slot and pool), so a
// pack whose work is one domain freezes that domain without every caller passing it.
// Any project load failure leaves it unset instead of failing slot resolution: release,
// cleanup, attach and fleet probes must keep working on a pack whose project.json is
// missing or invalid, and every domain-dependent path loads the project itself and
// fails there with the real error.
async function packDefaultDomain(projectName: string): Promise<string | undefined> {
  if (!projectName) return undefined;
  try {
    return (await loadProjectVars(projectName)).projectJson.default_domain;
  } catch (error) {
    // A missing pack is normal here; anything else silently drops the pack domain, so
    // say so once per pack and reason.
    const message = error instanceof Error ? error.message : String(error);
    if (
      !isMissingProjectConfigError(error) &&
      !warnedPackDomain.has(`${projectName}\0${message}`)
    ) {
      warnedPackDomain.add(`${projectName}\0${message}`);
      console.warn(`[slot-config] ${projectName}: default_domain unavailable (${message})`);
    }
    return undefined;
  }
}
const warnedPackDomain = new Set<string>();

/** `pools`: one readSlotPools() shared by the lookups of one operation; read now when omitted. */
export async function loadSlotVars(slotId: string, pools?: SlotPools): Promise<SlotVars> {
  const { pool, slot } = await resolveSlot(slotId, pools);

  const machine = pool.machine;
  const platform = slot.platform || pool.platform;
  const host = pool.host;
  const sshUser = pool.ssh_user;
  const osType = pool.os || 'linux';
  const claudePath = pool.claude_path || '';
  const codexPath = pool.codex_path || '';
  const opencodePath = pool.opencode_path || '';
  const cursorPath = pool.cursor_path || '';
  const grokPath = pool.grok_path || '';
  const piPath = pool.pi_path || '';
  const antigravityPath = pool.antigravity_path || '';
  const dispatchCmd = pool.dispatch_cmd || '';
  const recycleCmd = pool.recycle_cmd || '';

  const repo = slot.repo;
  const session = slot.session;

  const slotMode = effectiveSlotMode(slot);

  const slotEnabled = slotMode !== 'disabled';
  const sshTarget = `${sshUser}@${host}`;
  let remoteRepo = resolveRemoteRepo(repo, osType, sshUser);
  if (repo === '.' || repo.startsWith('./') || repo.startsWith('../')) {
    if (host === 'localhost' || host === '127.0.0.1') {
      remoteRepo = path.resolve(farmslotRoot(), repo);
    } else {
      throw new Error(
        `Relative repo path '${repo}' is only valid for localhost slots (slot ${slotId})`,
      );
    }
  }
  const projectName = slot.project || pool.project || '';
  const machineEnv = validateMachineEnv(pool.env, machine);

  // Flatten resources into resourceVars
  const resourceVars: Record<string, string> = {};
  for (const [_key, instance] of Object.entries(slot.resources ?? {})) {
    for (const [field, value] of Object.entries(instance)) {
      if (field in resourceVars)
        throw new Error(`Duplicate resource field '${field}' in slot ${slotId}`);
      const text = String(value);
      // Resource values are substituted verbatim into hooks, task files, and
      // dispatch prompts — a {{...}} token here would ship raw to a worker.
      if (/\{\{[^{}\n]+\}\}/.test(text)) {
        throw new Error(
          `Resource field '${field}' in slot ${slotId} must not contain template placeholders: ${text}`,
        );
      }
      resourceVars[field] = text;
    }
  }
  if (resourceVars.cdp_port) {
    assertFetchCompatibleCdpPort(slotId, resourceVars.cdp_port);
  }
  // Auto-inject
  resourceVars.platform = platform;
  resourceVars.slot_id = slotId;
  if (slot.app && !resourceVars.app) {
    resourceVars.app = slot.app;
  }
  const { fixtureOverrides, templateVars } = validateSlotOverrides(slot, machine);

  return {
    slotId,
    machine,
    platform,
    host,
    sshUser,
    osType,
    claudePath,
    codexPath,
    opencodePath,
    cursorPath,
    grokPath,
    piPath,
    antigravityPath,
    dispatchCmd,
    recycleCmd,
    repo,
    session,
    slotMode,
    slotEnabled,
    sshTarget,
    remoteRepo,
    projectName,
    domain: slot.domain ?? pool.domain ?? (await packDefaultDomain(projectName)),
    machineEnv,
    resourceVars,
    ...(fixtureOverrides ? { fixtureOverrides } : {}),
    ...(templateVars ? { templateVars } : {}),
  };
}

/** Every problem with a pool slot's `fixture_overrides` and `vars`; shared by the loader and pool writers. */
export function slotOverridesProblems(
  slot: Pick<RawPoolSlot, 'fixture_overrides' | 'vars' | 'resources'>,
): string[] {
  const problems = [
    ...slotFixtureOverridesProblems(slot.fixture_overrides),
    ...slotTemplateVarsProblems(slot.vars),
  ];
  // A resource field already renders as {{field}}; a slot var with its name would be dead config.
  const resourceNames = new Set(
    Object.values(slot.resources ?? {}).flatMap((instance) =>
      Object.keys(instance).map((name) => name.toLowerCase()),
    ),
  );
  for (const name of Object.keys(slot.vars ?? {})) {
    if (!isReservedSlotVarName(name) && resourceNames.has(name.toLowerCase()))
      problems.push(`vars.${name} collides with the slot resource field '${name.toLowerCase()}'`);
  }
  return problems;
}

/** Refuse an invalid slot override up front: a fixture sync must never fall back to the shared default. */
function validateSlotOverrides(
  slot: RawPoolSlot,
  machine: string,
): { fixtureOverrides?: SlotFixtureOverrides; templateVars?: SlotTemplateVars } {
  const problems = slotOverridesProblems(slot);
  if (problems.length > 0) {
    throw new SlotConfigError(
      'INVALID_SLOT_OVERRIDES',
      `pool ${machine}: slot ${slot.id} has invalid overrides: ${problems.join('; ')}`,
      { userAction: `Fix fixture_overrides / vars for slot ${slot.id} in pool/${machine}.json.` },
    );
  }
  const present = (map: Record<string, string> | undefined) =>
    map && Object.keys(map).length > 0 ? { ...map } : undefined;
  return { fixtureOverrides: present(slot.fixture_overrides), templateVars: present(slot.vars) };
}

// Values ship verbatim into shell exports on the machine, so reject anything
// that is not a plain string map and any name the shell would refuse.
function validateMachineEnv(raw: unknown, machine: string): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`pool ${machine}: env must be an object of string values`);
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!ENV_NAME_RE.test(name)) {
      throw new Error(`pool ${machine}: env name '${name}' is not a valid shell variable name`);
    }
    if (typeof value !== 'string') {
      throw new Error(`pool ${machine}: env.${name} must be a string`);
    }
    if (value.includes('\0')) {
      throw new Error(`pool ${machine}: env.${name} must not contain a NUL byte`);
    }
  }
  return Object.fromEntries(Object.entries(raw)) as Record<string, string>;
}

// ─── loadProjectVars ───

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
    )
      return { ...cached.value, sourceContext };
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

  parseProjectOwnedPaths(projectJson.fixtures?.owned_paths);
  validateAutoRecoveryConfig(projectJson, projectConfig);
  validateBacklogConfig(projectJson, projectConfig);
  normalizeRawSlotSelection(projectJson.slot_selection, projectConfig);
  validateRoadmapConfig(projectJson, projectConfig);
  const debrief = normalizeRawProjectDebrief(projectJson.debrief, projectConfig);
  validateScriptedConfig(projectJson, projectConfig);
  validateEvalHarnessesConfig(projectJson, projectConfig);
  resolveApprovalPolicy(projectJson.approvalPolicy);
  validateReviewConfig(projectJson, projectConfig);
  validatePublicationReviewConfig(projectJson, projectConfig);
  validatePrepareConfig(projectJson, projectConfig);
  validateRuntimeCapabilitiesConfig(projectJson, projectConfig);
  validateCommandEnvConfig(projectJson, projectConfig);
  validateExecutionTemplatesConfig(projectJson, projectConfig);
  validateRequiredSkillsConfig(projectJson, projectConfig);
  if (
    projectJson.default_domain !== undefined &&
    (typeof projectJson.default_domain !== 'string' ||
      !isValidDomainName(projectJson.default_domain))
  )
    throw new Error(`${projectConfig}: default_domain must be a valid domain`);
  normalizeRawStaticReview(projectJson.static_review, projectConfig, projectJson.reference_repos);
  normalizeProjectWorkflowDefaults(projectJson.workflow_defaults);
  if (projectJson.qa !== undefined) validateQaConfig(projectJson.qa);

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

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function validateEnvironmentMutation(value: unknown, field: string, projectConfig: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  const mutation = value as { unset?: unknown; set?: unknown };
  if (
    mutation.unset !== undefined &&
    (!Array.isArray(mutation.unset) ||
      mutation.unset.some((entry) => typeof entry !== 'string' || !ENV_NAME_RE.test(entry)))
  ) {
    throw new Error(`${projectConfig}: ${field}.unset must contain valid environment names`);
  }
  if (mutation.set !== undefined) {
    if (!mutation.set || typeof mutation.set !== 'object' || Array.isArray(mutation.set)) {
      throw new Error(`${projectConfig}: ${field}.set must be an object`);
    }
    for (const [name, entry] of Object.entries(mutation.set)) {
      if (!ENV_NAME_RE.test(name) || typeof entry !== 'string') {
        throw new Error(
          `${projectConfig}: ${field}.set must map valid environment names to strings`,
        );
      }
    }
  }
}

export function validateCommandEnvConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const commandEnv = projectJson.command_env;
  if (!commandEnv) return;
  // Base command_env predates domain overlays and remains load-compatible.
  // Validate only the newly introduced domains boundary here.
  if (commandEnv.domains === undefined) return;
  if (
    !commandEnv.domains ||
    typeof commandEnv.domains !== 'object' ||
    Array.isArray(commandEnv.domains)
  ) {
    throw new Error(`${projectConfig}: command_env.domains must be an object`);
  }
  for (const [domain, mutation] of Object.entries(commandEnv.domains)) {
    if (!isValidDomainName(domain)) {
      throw new Error(`${projectConfig}: command_env.domains key "${domain}" is invalid`);
    }
    validateEnvironmentMutation(mutation, `command_env.domains.${domain}`, projectConfig);
  }
}

/** Validate and project the static-review config without resolving the template catalog. */
export function normalizeRawStaticReview(
  raw: unknown,
  projectConfig: string,
  referenceRepos?: RawProjectJson['reference_repos'],
): ProjectConfig['staticReview'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${projectConfig}: static_review must be an object`);
  }
  const config = raw as Record<string, unknown>;
  if (
    Object.keys(config).some(
      (key) =>
        ![
          'template_id',
          'instruction_files',
          'rule_pack',
          'domain',
          'support',
          'workspace',
        ].includes(key),
    )
  ) {
    throw new Error(
      `${projectConfig}: static_review only accepts template_id, instruction_files, rule_pack, domain, support and workspace`,
    );
  }
  let rulePack: import('@farmslot/protocol').RequiredSkillReview | undefined;
  if (config.rule_pack !== undefined) {
    try {
      rulePack = parseReviewRuleDeclaration(config.rule_pack, 'static_review.rule_pack');
    } catch (error) {
      throw new Error(
        `${projectConfig}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (
    config.template_id !== undefined &&
    (typeof config.template_id !== 'string' || !/^\S+$/.test(config.template_id))
  ) {
    throw new Error(
      `${projectConfig}: static_review.template_id must be a non-empty catalog id without whitespace`,
    );
  }
  if (
    config.instruction_files !== undefined &&
    (!Array.isArray(config.instruction_files) ||
      config.instruction_files.some((file) => typeof file !== 'string' || !file.trim()))
  ) {
    throw new Error(
      `${projectConfig}: static_review.instruction_files must be an array of non-empty strings`,
    );
  }
  if (
    config.domain !== undefined &&
    (typeof config.domain !== 'string' || !isValidDomainName(config.domain))
  )
    throw new Error(`${projectConfig}: static_review.domain must be a valid domain`);
  let workspace: import('@farmslot/protocol').ReviewWorkspacePolicy | undefined;
  if (config.workspace !== undefined) {
    const value = config.workspace;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`${projectConfig}: static_review.workspace must be an object`);
    const raw = value as Record<string, unknown>;
    if (Object.keys(raw).some((key) => !['retention_days', 'root'].includes(key)))
      throw new Error(`${projectConfig}: static_review.workspace has an unsupported property`);
    if (
      raw.retention_days !== undefined &&
      (typeof raw.retention_days !== 'number' ||
        !Number.isSafeInteger(raw.retention_days) ||
        raw.retention_days <= 0)
    )
      throw new Error(
        `${projectConfig}: static_review.workspace.retention_days must be a positive integer`,
      );
    if (
      raw.root !== undefined &&
      (typeof raw.root !== 'string' || !path.isAbsolute(raw.root) || raw.root.includes('\0'))
    )
      throw new Error(`${projectConfig}: static_review.workspace.root must be an absolute path`);
    workspace = {
      ...(typeof raw.retention_days === 'number' ? { retentionDays: raw.retention_days } : {}),
      ...(typeof raw.root === 'string' ? { root: raw.root } : {}),
    };
  }
  if (config.support !== undefined)
    validateStaticReviewSupport(config.support, projectConfig, referenceRepos);
  return {
    ...(workspace ? { workspace } : {}),
    ...(config.domain !== undefined ? { domain: config.domain as string } : {}),
    ...(config.support !== undefined
      ? { support: structuredClone(config.support) as ReviewWorkspaceSupportConfig }
      : {}),
    ...(config.template_id !== undefined ? { templateId: config.template_id as string } : {}),
    ...(config.instruction_files !== undefined
      ? { instructionFiles: [...(config.instruction_files as string[])] }
      : {}),
    ...(rulePack ? { rulePack } : {}),
  };
}

/** Support environment values may bind only {{support}} and {{<key>_repo}} for declared reference repos. */
export function staticReviewSupportPlaceholdersAllowed(
  value: string,
  referenceRepos: RawProjectJson['reference_repos'],
): boolean {
  const keys = referenceRepoKeysIn(value);
  return (
    keys.every((key) => Object.hasOwn(referenceRepos ?? {}, key)) &&
    !keys
      .reduce(
        (rest, key) => rest.replaceAll(referenceRepoPlaceholder(key), ''),
        value.replaceAll('{{support}}', ''),
      )
      .includes('{{')
  );
}

export function validateStaticReviewSupport(
  raw: unknown,
  projectConfig: string,
  referenceRepos?: RawProjectJson['reference_repos'],
): asserts raw is ReviewWorkspaceSupportConfig {
  const object = (value: unknown, allowed: string[], field: string): Record<string, unknown> => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some((key) => !allowed.includes(key))
    )
      throw new Error(`${projectConfig}: ${field} has unsupported fields or is not an object`);
    return value as Record<string, unknown>;
  };
  const config = object(
    raw,
    ['skills', 'libraries', 'runtime', 'environment'],
    'static_review.support',
  );
  for (const kind of ['skills', 'libraries', 'runtime'] as const) {
    if (config[kind] === undefined) continue;
    if (kind !== 'runtime' && !Array.isArray(config[kind]))
      throw new Error(`${projectConfig}: static_review.support.${kind} must be an array`);
    const sources = kind === 'runtime' ? [config[kind]] : (config[kind] as unknown[]);
    const names = new Set<string>();
    for (const item of sources) {
      const field = `static_review.support.${kind}`;
      const source = object(
        item,
        [
          'name',
          'root',
          'subpath',
          ...(kind === 'libraries' ? [] : ['entry']),
          ...(kind === 'skills' ? ['install'] : []),
        ],
        field,
      );
      if (
        typeof source.name !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(source.name) ||
        names.has(source.name)
      )
        throw new Error(`${projectConfig}: ${field} requires unique safe names`);
      names.add(source.name);
      validateExecutionTemplatesConfig(
        {
          execution_templates: {
            sources: [
              {
                id: source.name,
                kind: 'workspace',
                root: source.root,
                ...(source.subpath !== undefined ? { subpath: source.subpath } : {}),
              },
            ],
          },
        } as RawProjectJson,
        projectConfig,
      );
      if (kind !== 'libraries') {
        if (typeof source.entry !== 'string')
          throw new Error(`${projectConfig}: ${field}.entry must be a relative file`);
        validateSafeRelativePath(source.entry, `${field}.entry`, projectConfig);
        if (
          source.entry.split(/[\\/]/).some((part) => !part || part === '.') ||
          /[\0\r\n]/.test(source.entry)
        )
          throw new Error(`${projectConfig}: ${field}.entry must be a confined relative file`);
        if (kind === 'skills' && /[\\/]/.test(source.entry))
          throw new Error(`${projectConfig}: skill entry must be at its source root`);
        if (kind === 'skills' && source.install !== undefined) {
          // ADR-058 Amendment 4: the skill repository's tools/install installs this skill for
          // `repo`, so the subpath names it as the installer does: domains/<domain>/skills/<skill>.
          const install = object(source.install, ['repo'], `${field}.install`);
          if (typeof install.repo !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(install.repo))
            throw new Error(`${projectConfig}: ${field}.install.repo must be a repository name`);
          if (
            typeof source.subpath !== 'string' ||
            !/^domains\/[a-z0-9][a-z0-9-]*\/skills\/[a-z0-9][a-z0-9-]*$/.test(source.subpath)
          )
            throw new Error(
              `${projectConfig}: ${field}.install needs subpath domains/<domain>/skills/<skill>`,
            );
        }
        if (kind === 'runtime' && !/\.(js|mjs|cjs)$/.test(source.entry))
          throw new Error(`${projectConfig}: runtime entry must be compiled Node code`);
      }
    }
  }
  if (config.environment !== undefined) {
    if (
      !config.environment ||
      typeof config.environment !== 'object' ||
      Array.isArray(config.environment)
    )
      throw new Error(`${projectConfig}: support environment must be an object`);
    for (const [name, value] of Object.entries(config.environment)) {
      if (
        !ENV_NAME_RE.test(name) ||
        ['PATH', 'NODE_OPTIONS', 'NODE_PATH', 'GIT_CEILING_DIRECTORIES'].includes(name) ||
        typeof value !== 'string' ||
        value.includes('\0') ||
        !staticReviewSupportPlaceholdersAllowed(value, referenceRepos)
      )
        throw new Error(`${projectConfig}: unsupported support environment binding ${name}`);
    }
  }
}

function validateSafeRelativePath(value: string, field: string, projectConfig: string): void {
  if (
    !value.trim() ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/).some((part) => part === '..')
  ) {
    throw new Error(`${projectConfig}: ${field} must be a safe relative path`);
  }
}

export function validateRequiredSkillsConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (projectJson.required_skills === undefined) return;
  try {
    parseRequiredSkillsConfig(projectJson.required_skills);
  } catch (error) {
    throw new Error(`${projectConfig}: ${(error as Error).message}`);
  }
}

export function validateExecutionTemplatesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const config = projectJson.execution_templates;
  if (!config) return;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${projectConfig}: execution_templates must be an object`);
  }

  if (config.sources !== undefined && !Array.isArray(config.sources)) {
    throw new Error(`${projectConfig}: execution_templates.sources must be an array`);
  }
  const sourceIds = new Set<string>();
  for (const [index, source] of (config.sources ?? []).entries()) {
    const field = `execution_templates.sources[${index}]`;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      throw new Error(`${projectConfig}: ${field} must be an object`);
    }
    if (typeof source.id !== 'string' || !source.id.trim()) {
      throw new Error(`${projectConfig}: ${field}.id must be a non-empty string`);
    }
    if (sourceIds.has(source.id)) {
      throw new Error(`${projectConfig}: duplicate execution-template source id "${source.id}"`);
    }
    sourceIds.add(source.id);
    if (!['workspace', 'user', 'package', 'fallback'].includes(source.kind)) {
      throw new Error(
        `${projectConfig}: ${field}.kind must be workspace, user, package, or fallback`,
      );
    }
    const root = source.root;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw new Error(`${projectConfig}: ${field}.root must be an object`);
    }
    const rootKeys = Object.keys(root);
    if ('sourceId' in root) {
      assertSourceEntry(root);
    }
    if (
      !('sourceId' in root) &&
      (rootKeys.length !== 1 || (rootKeys[0] !== 'projectPath' && rootKeys[0] !== 'env'))
    ) {
      throw new Error(
        `${projectConfig}: ${field}.root must define exactly one of projectPath or env`,
      );
    }
    if ('projectPath' in root) {
      if (typeof root.projectPath !== 'string') {
        throw new Error(`${projectConfig}: ${field}.root.projectPath must be a string`);
      }
      validateSafeRelativePath(root.projectPath, `${field}.root.projectPath`, projectConfig);
    }
    if ('env' in root && (typeof root.env !== 'string' || !ENV_NAME_RE.test(root.env))) {
      throw new Error(`${projectConfig}: ${field}.root.env must be a valid environment name`);
    }
    if (source.subpath !== undefined) {
      if (typeof source.subpath !== 'string') {
        throw new Error(`${projectConfig}: ${field}.subpath must be a string`);
      }
      validateSafeRelativePath(source.subpath, `${field}.subpath`, projectConfig);
    }
    if (
      source.domains !== undefined &&
      (!Array.isArray(source.domains) ||
        source.domains.length === 0 ||
        source.domains.some((domain) => typeof domain !== 'string' || !isValidDomainName(domain)))
    ) {
      throw new Error(`${projectConfig}: ${field}.domains must contain valid domain names`);
    }
  }

  if (config.defaults !== undefined && !Array.isArray(config.defaults)) {
    throw new Error(`${projectConfig}: execution_templates.defaults must be an array`);
  }
  for (const [index, rule] of (config.defaults ?? []).entries()) {
    const field = `execution_templates.defaults[${index}]`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new Error(`${projectConfig}: ${field} must be an object`);
    }
    if (typeof rule.templateId !== 'string' || !rule.templateId.trim()) {
      throw new Error(`${projectConfig}: ${field}.templateId must be a non-empty string`);
    }
    if (!rule.when || typeof rule.when !== 'object' || Array.isArray(rule.when)) {
      throw new Error(`${projectConfig}: ${field}.when must be an object`);
    }
    const unknown = Object.keys(rule.when).filter(
      (key) => !['flow', 'platform', 'runMode', 'domain'].includes(key),
    );
    if (unknown.length > 0) {
      throw new Error(`${projectConfig}: ${field}.when contains unknown field "${unknown[0]}"`);
    }
    for (const key of ['flow', 'platform'] as const) {
      const value = rule.when[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
        throw new Error(`${projectConfig}: ${field}.when.${key} must be a non-empty string`);
      }
    }
    if (
      rule.when.runMode !== undefined &&
      !['autonomous', 'interactive', 'validation'].includes(rule.when.runMode)
    ) {
      throw new Error(`${projectConfig}: ${field}.when.runMode is invalid`);
    }
    if (
      rule.when.domain !== undefined &&
      (typeof rule.when.domain !== 'string' || !isValidDomainName(rule.when.domain))
    ) {
      throw new Error(`${projectConfig}: ${field}.when.domain is invalid`);
    }
  }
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

export function validateReviewConfig(projectJson: RawProjectJson, projectConfig: string): void {
  if ('self_review' in projectJson)
    throw new Error(
      `${projectConfig}: self_review was removed; convert it to review with a warm/cold mode`,
    );
  const review = projectJson.review;
  if (!review) return;
  if (typeof review !== 'object' || Array.isArray(review))
    throw new Error(`${projectConfig}: review must be an object`);
  const allowed = [
    'enabled',
    'runner',
    'model',
    'effort',
    'max_retries',
    'review_timeout_min',
    'review_inactivity_timeout_min',
    'execution_templates',
    'mode',
  ];
  const unknown = Object.keys(review).find((key) => !allowed.includes(key));
  if (unknown)
    throw new Error(
      `${projectConfig}: review contains unsupported property: ${unknown}${unknown === 'session_policy' ? '; convert session policy to review.mode warm or cold' : ''}`,
    );
  if (review.mode !== undefined && !isReviewMode(review.mode))
    throw new Error(`${projectConfig}: review.mode must be warm or cold`);
  if (
    review.review_inactivity_timeout_min !== undefined &&
    (!Number.isFinite(review.review_inactivity_timeout_min) ||
      review.review_inactivity_timeout_min <= 0)
  )
    throw new Error(`${projectConfig}: review.review_inactivity_timeout_min must be positive`);
}

export function validatePublicationReviewConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.publication_review;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg))
    throw new Error(`${projectConfig}: publication_review must be an object`);
  const unknownFlow = Object.keys(cfg).find((key) => key !== 'fix-bug' && key !== 'dev');
  if (unknownFlow)
    throw new Error(
      `${projectConfig}: publication_review contains unsupported flow: ${unknownFlow}`,
    );
  for (const flow of ['fix-bug', 'dev'] as const) {
    const flowConfig = cfg[flow];
    if (!flowConfig) continue;
    if (typeof flowConfig !== 'object' || Array.isArray(flowConfig))
      throw new Error(`${projectConfig}: publication_review.${flow} must be an object`);
    const unknown = Object.keys(flowConfig).find((key) => key !== 'minimum_reviews');
    if (unknown) {
      const hint =
        unknown === 'minimum_independent_reviews'
          ? '; convert it to minimum_reviews'
          : unknown === 'require_cross_runner'
            ? '; remove runner-diversity policy'
            : '';
      throw new Error(
        `${projectConfig}: publication_review.${flow} contains unsupported property: ${unknown}${hint}`,
      );
    }
    const minReviews = flowConfig.minimum_reviews;
    if (minReviews !== undefined && (!Number.isInteger(minReviews) || minReviews < 0)) {
      throw new Error(
        `${projectConfig}: publication_review.${flow}.minimum_reviews must be a non-negative integer`,
      );
    }
  }
}

export function validateEvalHarnessesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.eval_harnesses;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: eval_harnesses must be an object`);
  }
  for (const [name, entry] of Object.entries(cfg)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error(`${projectConfig}: eval_harnesses key "${name}" is invalid`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${projectConfig}: eval_harnesses.${name} must be an object`);
    }
    for (const field of ['repo_url', 'path', 'local_path', 'default_ref', 'source'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        throw new Error(`${projectConfig}: eval_harnesses.${name}.${field} must be a string`);
      }
    }
    if (!entry.repo_url && !entry.local_path) {
      throw new Error(
        `${projectConfig}: eval_harnesses.${name} must define repo_url or local_path`,
      );
    }
    if (entry.repo_url && !entry.path) {
      throw new Error(`${projectConfig}: eval_harnesses.${name}.path is required with repo_url`);
    }
  }
}

function validateStringArray(value: unknown, field: string, projectConfig: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${projectConfig}: auto_recovery.${field} must be a string[]`);
  }
}

export function validateAutoRecoveryConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.auto_recovery;
  if (!cfg) return;
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean')
    throw new Error(`${projectConfig}: auto_recovery.enabled must be a boolean`);
  if (cfg.maxAttempts !== undefined && (!Number.isInteger(cfg.maxAttempts) || cfg.maxAttempts < 0))
    throw new Error(`${projectConfig}: auto_recovery.maxAttempts must be a non-negative integer`);
  validateStringArray(cfg.allowedSteps, 'allowedSteps', projectConfig);
  validateStringArray(cfg.allowedCategories, 'allowedCategories', projectConfig);
  if (
    cfg.allowedCategories?.some(
      (category) => !(FAILURE_CATEGORIES as readonly string[]).includes(category),
    )
  ) {
    throw new Error(
      `${projectConfig}: auto_recovery.allowedCategories contains an unknown failure category`,
    );
  }
  validateStringArray(cfg.disabled_patterns, 'disabled_patterns', projectConfig);
  if (cfg.llm?.enabled !== undefined && typeof cfg.llm.enabled !== 'boolean')
    throw new Error(`${projectConfig}: auto_recovery.llm.enabled must be a boolean`);
  if (
    cfg.llm?.dailyUsdCap !== undefined &&
    (typeof cfg.llm.dailyUsdCap !== 'number' ||
      !Number.isFinite(cfg.llm.dailyUsdCap) ||
      cfg.llm.dailyUsdCap < 0)
  )
    throw new Error(
      `${projectConfig}: auto_recovery.llm.dailyUsdCap must be a finite non-negative number`,
    );
  if (
    cfg.llm?.timeoutMs !== undefined &&
    (!Number.isInteger(cfg.llm.timeoutMs) || cfg.llm.timeoutMs < 0)
  )
    throw new Error(`${projectConfig}: auto_recovery.llm.timeoutMs must be a non-negative integer`);
}

export function validateBacklogConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.backlog;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: backlog must be an object`);
  }
  if (cfg.auto_dispatch !== undefined) {
    if (typeof cfg.auto_dispatch !== 'object' || Array.isArray(cfg.auto_dispatch)) {
      throw new Error(`${projectConfig}: backlog.auto_dispatch must be an object`);
    }
    if (typeof cfg.auto_dispatch.enabled !== 'boolean') {
      throw new Error(`${projectConfig}: backlog.auto_dispatch.enabled must be a boolean`);
    }
  }
}

export function validateRoadmapConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.roadmap;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: roadmap must be an object`);
  }
  if (cfg.refinement_prompt !== undefined && typeof cfg.refinement_prompt !== 'string') {
    throw new Error(`${projectConfig}: roadmap.refinement_prompt must be a string`);
  }
  if (cfg.refinement_prompt_path !== undefined && typeof cfg.refinement_prompt_path !== 'string') {
    throw new Error(`${projectConfig}: roadmap.refinement_prompt_path must be a string`);
  }
  if (cfg.runner_command !== undefined && typeof cfg.runner_command !== 'string') {
    throw new Error(`${projectConfig}: roadmap.runner_command must be a string`);
  }
  if (cfg.farmslot_command !== undefined && typeof cfg.farmslot_command !== 'string') {
    throw new Error(`${projectConfig}: roadmap.farmslot_command must be a string`);
  }
}

export function validateScriptedConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.scripted;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: scripted must be an object`);
  }
  if (cfg.commands === undefined) return;
  if (typeof cfg.commands !== 'object' || Array.isArray(cfg.commands)) {
    throw new Error(`${projectConfig}: scripted.commands must be an object`);
  }
  for (const [name, commandConfig] of Object.entries(cfg.commands)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error(`${projectConfig}: scripted.commands key "${name}" is invalid`);
    }
    if (!commandConfig || typeof commandConfig !== 'object' || Array.isArray(commandConfig)) {
      throw new Error(`${projectConfig}: scripted.commands.${name} must be an object`);
    }
    if (typeof commandConfig.command !== 'string' || !commandConfig.command.trim()) {
      throw new Error(
        `${projectConfig}: scripted.commands.${name}.command must be a non-empty string`,
      );
    }
    const timeoutMs = commandConfig.timeout_ms ?? commandConfig.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      throw new Error(
        `${projectConfig}: scripted.commands.${name}.timeout_ms must be a positive integer`,
      );
    }
    if (commandConfig.cwd !== undefined && typeof commandConfig.cwd !== 'string') {
      throw new Error(`${projectConfig}: scripted.commands.${name}.cwd must be a string`);
    }
    if (commandConfig.runtime !== undefined && !isScriptedCommandRuntime(commandConfig.runtime)) {
      throw new Error(`${projectConfig}: scripted.commands.${name}.runtime must be "self-managed"`);
    }
  }
}

export function validatePrepareConfig(projectJson: RawProjectJson, projectConfig: string): void {
  const cfg = projectJson.prepare;
  if (!cfg) return;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: prepare must be an object`);
  }
  const profiles = cfg.profiles ?? {};
  if (typeof profiles !== 'object' || Array.isArray(profiles)) {
    throw new Error(`${projectConfig}: prepare.profiles must be an object`);
  }
  const profileNames = Object.keys(profiles);
  if (!cfg.core && profileNames.length === 0) {
    throw new Error(`${projectConfig}: prepare must define core or at least one profile`);
  }

  const validateProfile = (
    field: string,
    profile: NonNullable<NonNullable<RawProjectJson['prepare']>['profiles']>[string],
    options: { allowFallback: boolean; name?: string },
  ): void => {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error(`${projectConfig}: ${field} must be an object`);
    }
    if (profile.label !== undefined && typeof profile.label !== 'string') {
      throw new Error(`${projectConfig}: ${field}.label must be a string`);
    }
    if (profile.description !== undefined && typeof profile.description !== 'string') {
      throw new Error(`${projectConfig}: ${field}.description must be a string`);
    }
    const phases = profile.phases;
    if (!Array.isArray(phases) || phases.length === 0) {
      throw new Error(`${projectConfig}: ${field}.phases must be a non-empty array`);
    }
    for (const phase of phases) {
      if (!(PREPARE_PHASES as readonly string[]).includes(phase)) {
        throw new Error(
          `${projectConfig}: ${field}.phases contains unknown phase "${phase}" (allowed: ${PREPARE_PHASES.join(', ')})`,
        );
      }
    }
    if (new Set(phases).size !== phases.length) {
      throw new Error(`${projectConfig}: ${field}.phases contains duplicates`);
    }
    if (profile.hooks !== undefined) {
      if (typeof profile.hooks !== 'object' || Array.isArray(profile.hooks)) {
        throw new Error(`${projectConfig}: ${field}.hooks must be an object`);
      }
      for (const [hookName, hookCmd] of Object.entries(profile.hooks)) {
        if (typeof hookCmd !== 'string' || !hookCmd.trim()) {
          throw new Error(
            `${projectConfig}: ${field}.hooks.${hookName} must be a non-empty string`,
          );
        }
      }
    }
    const requires = profile.requires;
    if (requires !== undefined) {
      if (!options.allowFallback) {
        throw new Error(`${projectConfig}: ${field}.requires is not valid for core prepare`);
      }
      if (!Array.isArray(requires)) {
        throw new Error(`${projectConfig}: ${field}.requires must be an array`);
      }
      for (const requirement of requires) {
        if (!(PREPARE_REQUIREMENTS as readonly string[]).includes(requirement)) {
          throw new Error(
            `${projectConfig}: ${field}.requires contains unknown check "${requirement}" (allowed: ${PREPARE_REQUIREMENTS.join(', ')})`,
          );
        }
      }
      if (new Set(requires).size !== requires.length) {
        throw new Error(`${projectConfig}: ${field}.requires contains duplicates`);
      }
    }
    if (profile.fallback !== undefined) {
      if (!options.allowFallback) {
        throw new Error(`${projectConfig}: ${field}.fallback is not valid for core prepare`);
      }
      if (typeof profile.fallback !== 'string' || !(profile.fallback in profiles)) {
        throw new Error(`${projectConfig}: ${field}.fallback must name an existing profile`);
      }
      if (profile.fallback === options.name) {
        throw new Error(`${projectConfig}: ${field}.fallback must not be itself`);
      }
    }
    if (Array.isArray(requires) && requires.length > 0 && !profile.fallback) {
      throw new Error(`${projectConfig}: ${field} declares requires but no fallback profile`);
    }
    if (profile.pinned_kind !== undefined) {
      if (!options.allowFallback) {
        throw new Error(`${projectConfig}: ${field}.pinned_kind is not valid for core prepare`);
      }
      if (!(PREPARE_PINNED_KINDS as readonly unknown[]).includes(profile.pinned_kind)) {
        throw new Error(
          `${projectConfig}: ${field}.pinned_kind must be one of: ${PREPARE_PINNED_KINDS.join(', ')}`,
        );
      }
    }
  };

  if (cfg.core) {
    validateProfile('prepare.core', cfg.core, { allowFallback: false });
    if (Object.prototype.hasOwnProperty.call(profiles, 'core')) {
      throw new Error(
        `${projectConfig}: prepare.profiles must not define reserved profile "core" when prepare.core exists`,
      );
    }
  }
  for (const [name, profile] of Object.entries(profiles)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error(`${projectConfig}: prepare.profiles key "${name}" is invalid`);
    }
    validateProfile(`prepare.profiles.${name}`, profile, { allowFallback: true, name });
  }
  // Fallback chains must terminate. requires⇒fallback guarantees every chain
  // keeps extending until a profile with no requires; only a cycle violates that.
  for (const name of profileNames) {
    const seen = new Set<string>([name]);
    let current = profiles[name].fallback;
    while (current) {
      if (seen.has(current)) {
        throw new Error(
          `${projectConfig}: prepare.profiles fallback chain from "${name}" contains a cycle at "${current}"`,
        );
      }
      seen.add(current);
      current = profiles[current].fallback;
    }
  }
  if (cfg.default !== undefined) {
    if (typeof cfg.default !== 'string' || !(cfg.default in profiles)) {
      throw new Error(`${projectConfig}: prepare.default must name an existing profile`);
    }
  }
  validatePinnedProfiles(projectJson, profiles, projectConfig);
  if (
    cfg.compatibility_profile !== undefined &&
    (typeof cfg.compatibility_profile !== 'string' || !(cfg.compatibility_profile in profiles))
  ) {
    throw new Error(
      `${projectConfig}: prepare.compatibility_profile must name an existing profile`,
    );
  }
}

/**
 * `prepare.pinned_profiles`: a pinned comparison run selects strictly from these, so
 * every entry must be a profile that declares what it installs (`pinned_kind`);
 * otherwise a profile with no `requires` would pass strict selection vacuously.
 */
function validatePinnedProfiles(
  projectJson: RawProjectJson,
  profiles: NonNullable<NonNullable<RawProjectJson['prepare']>['profiles']>,
  projectConfig: string,
): void {
  const pinned = projectJson.prepare?.pinned_profiles;
  if (pinned === undefined) return;
  const checkList = (field: string, list: unknown): void => {
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`${projectConfig}: ${field} must be a non-empty array`);
    }
    if (new Set(list).size !== list.length) {
      throw new Error(`${projectConfig}: ${field} contains duplicates`);
    }
    for (const name of list) {
      if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(profiles, name)) {
        throw new Error(`${projectConfig}: ${field} names unknown profile "${String(name)}"`);
      }
      if (!profiles[name].pinned_kind) {
        throw new Error(
          `${projectConfig}: ${field} lists "${name}", which declares no pinned_kind`,
        );
      }
    }
  };
  if (Array.isArray(pinned)) {
    checkList('prepare.pinned_profiles', pinned);
    return;
  }
  if (!pinned || typeof pinned !== 'object') {
    throw new Error(
      `${projectConfig}: prepare.pinned_profiles must be an array or an object keyed by platform`,
    );
  }
  const platforms = Object.keys(pinned);
  if (platforms.length === 0) {
    throw new Error(`${projectConfig}: prepare.pinned_profiles must name at least one platform`);
  }
  for (const platform of platforms) {
    if (
      projectJson.platforms &&
      !Object.prototype.hasOwnProperty.call(projectJson.platforms, platform)
    ) {
      throw new Error(
        `${projectConfig}: prepare.pinned_profiles.${platform} is not a platform of this project`,
      );
    }
    checkList(`prepare.pinned_profiles.${platform}`, pinned[platform]);
  }
}

const CAPABILITY_ID_RE = /^[a-z][a-z0-9.-]*$/;

function validateCapabilityActionRef(
  ref: RawRuntimeCapabilityActionRef | undefined,
  field: string,
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new Error(`${projectConfig}: ${field} must be an action reference`);
  }
  if (ref.kind === 'resource') {
    const resourceId = ref.resource_id;
    const action = ref.action;
    if (typeof resourceId !== 'string' || !projectJson.resources?.[resourceId]) {
      throw new Error(`${projectConfig}: ${field}.resource_id must name an existing resource`);
    }
    if (!['boot', 'health', 'shutdown', 'relaunch'].includes(String(action))) {
      throw new Error(`${projectConfig}: ${field}.action is invalid`);
    }
    const resource = projectJson.resources[resourceId];
    const hasAction =
      action === 'health'
        ? Boolean(resource.hooks?.health || resource.watch)
        : Boolean(resource.hooks?.[action as 'boot' | 'shutdown' | 'relaunch']);
    if (!hasAction) {
      throw new Error(
        `${projectConfig}: ${field} references missing resource action ${resourceId}.${action}`,
      );
    }
    return;
  }
  if (ref.kind === 'slot-action') {
    const actionId = ref.action_id;
    if (typeof actionId !== 'string' || !actionId.trim()) {
      throw new Error(`${projectConfig}: ${field}.action_id must be a non-empty string`);
    }
    const [resourceId, nestedActionId] = actionId.split('.', 2);
    const exists =
      Boolean(projectJson.slot_actions?.[actionId]) ||
      Boolean(nestedActionId && projectJson.resources?.[resourceId]?.actions?.[nestedActionId]);
    if (!exists) {
      throw new Error(`${projectConfig}: ${field}.action_id must name an existing slot action`);
    }
    return;
  }
  throw new Error(`${projectConfig}: ${field}.kind must be resource or slot-action`);
}

/** ADR-054 postures a project may configure retention for. */
const POSTURE_RETENTION_BOUNDARIES = ['operator-wait', 'terminal'] as const;
const POSTURE_RETENTIONS = ['retain', 'warm', 'stop'] as const;

function validatePostureRetentionMap(
  raw: Record<string, string> | undefined,
  field: string,
  projectConfig: string,
  present: boolean,
): void {
  if (!present) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  for (const [posture, retention] of Object.entries(raw)) {
    if (
      !POSTURE_RETENTION_BOUNDARIES.includes(
        posture as (typeof POSTURE_RETENTION_BOUNDARIES)[number],
      )
    ) {
      throw new Error(
        `${projectConfig}: ${field}."${posture}" is not a configurable posture (${POSTURE_RETENTION_BOUNDARIES.join(', ')})`,
      );
    }
    if (!POSTURE_RETENTIONS.includes(retention as (typeof POSTURE_RETENTIONS)[number])) {
      throw new Error(
        `${projectConfig}: ${field}."${posture}" must be ${POSTURE_RETENTIONS.join(', ')}`,
      );
    }
    // Terminal stops every run- and family-owned provider in dependency order,
    // bypassing keep-warm (ADR-054). A project cannot pin one open or warm past
    // the end of the run, so `stop` is the only meaningful value here.
    if (posture === 'terminal' && retention !== 'stop') {
      throw new Error(`${projectConfig}: ${field}."terminal" must be stop`);
    }
  }
}

/** Percent thresholds are 1..100; the load multiplier is load average over
 * cores, so it is only bounded below. */
function validatePressurePercent(
  value: unknown,
  field: string,
  projectConfig: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new Error(`${projectConfig}: ${field} must be a number greater than 0 and at most 100`);
  }
  return value;
}

function validateHostPressureAdmission(
  raw: NonNullable<RawProjectJson['runtime_capabilities']>['host_pressure_admission'],
  projectConfig: string,
): void {
  if (raw === undefined) return;
  const field = 'runtime_capabilities.host_pressure_admission';
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  if (raw.mode === undefined) {
    throw new Error(
      `${projectConfig}: ${field}.mode is required (${HOST_PRESSURE_ADMISSION_MODES.join(', ')})`,
    );
  }
  if (!HOST_PRESSURE_ADMISSION_MODES.includes(raw.mode as HostPressureAdmissionMode)) {
    throw new Error(
      `${projectConfig}: ${field}.mode must be ${HOST_PRESSURE_ADMISSION_MODES.join(', ')}`,
    );
  }
  if (raw.load1_critical_multiplier !== undefined) {
    const value = raw.load1_critical_multiplier;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(
        `${projectConfig}: ${field}.load1_critical_multiplier must be a positive number`,
      );
    }
  }
  validatePressurePercent(raw.cpu_critical_percent, `${field}.cpu_critical_percent`, projectConfig);
  validatePressurePercent(
    raw.memory_critical_percent,
    `${field}.memory_critical_percent`,
    projectConfig,
  );
  validatePressurePercent(
    raw.disk_critical_percent,
    `${field}.disk_critical_percent`,
    projectConfig,
  );
}

export function validateRuntimeCapabilitiesConfig(
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  const cfg = projectJson.runtime_capabilities;
  const recordingCapability = projectJson.recipe?.recordingCapability;
  if (!cfg) {
    if (recordingCapability)
      throw new Error(
        `${projectConfig}: recipe.recordingCapability requires a declared runtime capability`,
      );
    return;
  }
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`${projectConfig}: runtime_capabilities must be an object`);
  }
  const providers = cfg.providers;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
    throw new Error(`${projectConfig}: runtime_capabilities.providers must be an object`);
  }
  if (recordingCapability && !Object.prototype.hasOwnProperty.call(providers, recordingCapability))
    throw new Error(
      `${projectConfig}: recipe.recordingCapability '${recordingCapability}' is not declared`,
    );
  validatePostureRetentionMap(
    cfg.posture?.defaults,
    'runtime_capabilities.posture.defaults',
    projectConfig,
    cfg.posture !== undefined,
  );
  validateHostPressureAdmission(cfg.host_pressure_admission, projectConfig);
  const ids = Object.keys(providers);
  if (ids.length === 0) {
    throw new Error(`${projectConfig}: runtime_capabilities.providers must not be empty`);
  }
  for (const [id, provider] of Object.entries(providers)) {
    const field = `runtime_capabilities.providers.${id}`;
    if (!CAPABILITY_ID_RE.test(id)) {
      throw new Error(`${projectConfig}: runtime capability id "${id}" is invalid`);
    }
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
      throw new Error(`${projectConfig}: ${field} must be an object`);
    }
    if (typeof provider.label !== 'string' || !provider.label.trim()) {
      throw new Error(`${projectConfig}: ${field}.label must be a non-empty string`);
    }
    if (typeof provider.version !== 'string' || !provider.version.trim()) {
      throw new Error(`${projectConfig}: ${field}.version must be a non-empty string`);
    }
    if (!['exclusive', 'shared'].includes(String(provider.share_policy))) {
      throw new Error(`${projectConfig}: ${field}.share_policy must be exclusive or shared`);
    }
    if (!provider.cost || !['low', 'medium', 'high'].includes(String(provider.cost.class))) {
      throw new Error(`${projectConfig}: ${field}.cost.class must be low, medium, or high`);
    }
    if (!Array.isArray(provider.cost.resources)) {
      throw new Error(`${projectConfig}: ${field}.cost.resources must be an array`);
    }
    for (const [index, resource] of provider.cost.resources.entries()) {
      if (!resource || typeof resource.id !== 'string' || !resource.id.trim()) {
        throw new Error(`${projectConfig}: ${field}.cost.resources.${index}.id is required`);
      }
      if (!['exclusive', 'shared'].includes(String(resource.access))) {
        throw new Error(`${projectConfig}: ${field}.cost.resources.${index}.access is invalid`);
      }
      if (
        resource.kind !== undefined &&
        !['port', 'device', 'process', 'service', 'other'].includes(String(resource.kind))
      ) {
        throw new Error(`${projectConfig}: ${field}.cost.resources.${index}.kind is invalid`);
      }
      // Rejected rather than defaulted: a misspelled scope would silently
      // narrow a fleet-wide device back to its own slot, which is the failure
      // scopes exist to prevent.
      if (resource.scope !== undefined && !isRuntimeCapabilityClaimScope(resource.scope)) {
        throw new Error(
          `${projectConfig}: ${field}.cost.resources.${index}.scope must be slot, machine, or fleet`,
        );
      }
      if (
        resource.capacity !== undefined &&
        (resource.access !== 'shared' ||
          !Number.isSafeInteger(resource.capacity) ||
          resource.capacity < 1)
      )
        throw new Error(
          `${projectConfig}: ${field}.cost.resources.${index}.capacity must be a positive integer on a shared claim`,
        );
      if (resource.binding !== undefined && resource.binding !== 'recording-target') {
        throw new Error(
          `${projectConfig}: ${field}.cost.resources.${index}.binding must be recording-target`,
        );
      }
      if (resource.binding === 'recording-target') {
        if (
          resource.access !== 'exclusive' ||
          !['machine', 'fleet'].includes(String(resource.scope))
        ) {
          throw new Error(
            `${projectConfig}: ${field}.cost.resources.${index} recording-target binding requires exclusive access and explicit machine or fleet scope`,
          );
        }
        if (
          !provider.parameters ||
          typeof provider.parameters !== 'object' ||
          Array.isArray(provider.parameters)
        ) {
          throw new Error(
            `${projectConfig}: ${field}.parameters must declare a JSON Schema for recording-target binding`,
          );
        }
      }
    }
    if (provider.dependencies !== undefined) {
      if (
        !Array.isArray(provider.dependencies) ||
        provider.dependencies.some((dep) => typeof dep !== 'string')
      ) {
        throw new Error(`${projectConfig}: ${field}.dependencies must be a string array`);
      }
      for (const dependency of provider.dependencies) {
        if (!(dependency in providers) || dependency === id) {
          throw new Error(
            `${projectConfig}: ${field}.dependencies contains invalid id "${dependency}"`,
          );
        }
      }
      if (new Set(provider.dependencies).size !== provider.dependencies.length) {
        throw new Error(`${projectConfig}: ${field}.dependencies contains duplicates`);
      }
    }
    if (
      !provider.actions ||
      typeof provider.actions !== 'object' ||
      Array.isArray(provider.actions)
    ) {
      throw new Error(`${projectConfig}: ${field}.actions must be an object`);
    }
    validateCapabilityActionRef(
      provider.actions.acquire,
      `${field}.actions.acquire`,
      projectJson,
      projectConfig,
    );
    validateCapabilityActionRef(
      provider.actions.health,
      `${field}.actions.health`,
      projectJson,
      projectConfig,
    );
    validateCapabilityActionRef(
      provider.actions.release,
      `${field}.actions.release`,
      projectJson,
      projectConfig,
    );
    if (provider.affected_resources !== undefined) {
      if (!Array.isArray(provider.affected_resources)) {
        throw new Error(`${projectConfig}: ${field}.affected_resources must be an array`);
      }
      const seen = new Set<string>();
      for (const [index, claim] of provider.affected_resources.entries()) {
        const claimField = `${field}.affected_resources.${index}`;
        if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
          throw new Error(`${projectConfig}: ${claimField} must be an object`);
        }
        // Own properties only: a plain `in`/index check accepts `constructor`
        // and every other inherited key as if it named a real resource.
        if (
          typeof claim.resource_id !== 'string' ||
          !projectJson.resources ||
          !Object.hasOwn(projectJson.resources, claim.resource_id)
        ) {
          throw new Error(
            `${projectConfig}: ${claimField}.resource_id must name an existing resource`,
          );
        }
        if (seen.has(claim.resource_id)) {
          throw new Error(`${projectConfig}: ${claimField}.resource_id is declared twice`);
        }
        seen.add(claim.resource_id);
        if (
          claim.ownership !== undefined &&
          !RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS.includes(
            claim.ownership as RuntimeCapabilityAffectedOwnership,
          )
        ) {
          throw new Error(
            `${projectConfig}: ${claimField}.ownership must be ${RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS.join(' or ')}`,
          );
        }
        if (
          claim.release_effect !== undefined &&
          !RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS.includes(
            claim.release_effect as RuntimeCapabilityAffectedReleaseEffect,
          )
        ) {
          throw new Error(
            `${projectConfig}: ${claimField}.release_effect must be ${RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS.join(' or ')}`,
          );
        }
        // A claim states what machine parking will do, so the resource has to
        // be able to do it. `stop` means the park shuts it down and the restore
        // boots it back, which needs both hooks; `retain` touches neither but
        // restore must still be able to prove it stayed running.
        const claimed = projectJson.resources[claim.resource_id];
        const effect = claim.release_effect ?? 'stop';
        if (effect === 'stop' && !(claimed.hooks?.boot && claimed.hooks?.shutdown)) {
          throw new Error(
            `${projectConfig}: ${claimField} declares release_effect "stop" but resource '${claim.resource_id}' lacks boot and shutdown hooks`,
          );
        }
        // A watch does not substitute here: resource polling reports a resource
        // with no health hook as `unknown` whatever its watch says, so restore
        // could never prove a watch-only resource stayed running.
        if (effect === 'retain' && !claimed.hooks?.health) {
          throw new Error(
            `${projectConfig}: ${claimField} declares release_effect "retain" but resource '${claim.resource_id}' has no health hook to prove it stayed running`,
          );
        }
      }
    }
    if (
      !Array.isArray(provider.release_effects) ||
      provider.release_effects.some((effect) => typeof effect !== 'string' || !effect.trim())
    ) {
      throw new Error(`${projectConfig}: ${field}.release_effects must contain strings`);
    }
    if (
      provider.keep_warm_ms !== undefined &&
      (!Number.isInteger(provider.keep_warm_ms) || provider.keep_warm_ms < 0)
    ) {
      throw new Error(`${projectConfig}: ${field}.keep_warm_ms must be a non-negative integer`);
    }
    validatePostureRetentionMap(
      provider.retention,
      `${field}.retention`,
      projectConfig,
      provider.retention !== undefined,
    );
    if (
      provider.parameters !== undefined &&
      (!provider.parameters ||
        typeof provider.parameters !== 'object' ||
        Array.isArray(provider.parameters))
    ) {
      throw new Error(`${projectConfig}: ${field}.parameters must be a JSON Schema object`);
    }
  }
  for (const id of ids) {
    const visiting = new Set<string>();
    const visit = (candidate: string): void => {
      if (visiting.has(candidate)) {
        throw new Error(
          `${projectConfig}: runtime capability dependency cycle contains "${candidate}"`,
        );
      }
      visiting.add(candidate);
      for (const dependency of providers[candidate]?.dependencies ?? []) visit(dependency);
      visiting.delete(candidate);
    };
    visit(id);
  }
}

export function normalizeRawProjectBacklog(
  raw: RawProjectJson['backlog'],
): ProjectConfig['backlog'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const autoDispatch = raw.auto_dispatch;
  return {
    ...(autoDispatch && typeof autoDispatch === 'object' && !Array.isArray(autoDispatch)
      ? {
          autoDispatch: {
            ...(typeof autoDispatch.enabled === 'boolean' ? { enabled: autoDispatch.enabled } : {}),
          },
        }
      : {}),
  };
}

/** Validate `slot_selection`; absent stays absent and the gateway applies `any`. */
export function normalizeRawSlotSelection(
  raw: unknown,
  projectConfig: string,
): ProjectSlotSelectionConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${projectConfig}: slot_selection must be an object`);
  const physicalDevices = (raw as { physical_devices?: unknown }).physical_devices ?? 'any';
  if (!PHYSICAL_DEVICE_SLOT_POLICIES.includes(physicalDevices as PhysicalDeviceSlotPolicy))
    throw new Error(
      `${projectConfig}: slot_selection.physical_devices must be one of: ${PHYSICAL_DEVICE_SLOT_POLICIES.join(', ')}`,
    );
  return { physicalDevices: physicalDevices as PhysicalDeviceSlotPolicy };
}

export function normalizeRawProjectRoadmap(
  raw: RawProjectJson['roadmap'],
): ProjectConfig['roadmap'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const refinementPrompt =
    typeof raw.refinement_prompt === 'string' && raw.refinement_prompt.trim()
      ? raw.refinement_prompt.trim()
      : undefined;
  const refinementPromptPath =
    typeof raw.refinement_prompt_path === 'string' && raw.refinement_prompt_path.trim()
      ? raw.refinement_prompt_path.trim()
      : undefined;
  const runner =
    typeof raw.runner === 'string' && raw.runner.trim() ? raw.runner.trim() : undefined;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
  const runnerCommand =
    typeof raw.runner_command === 'string' && raw.runner_command.trim()
      ? raw.runner_command.trim()
      : undefined;
  const farmslotCommand =
    typeof raw.farmslot_command === 'string' && raw.farmslot_command.trim()
      ? raw.farmslot_command.trim()
      : undefined;
  if (
    !refinementPrompt &&
    !refinementPromptPath &&
    !runner &&
    !model &&
    !runnerCommand &&
    !farmslotCommand
  )
    return undefined;
  return {
    ...(refinementPrompt ? { refinementPrompt } : {}),
    ...(refinementPromptPath ? { refinementPromptPath } : {}),
    ...(runner ? { runner } : {}),
    ...(model ? { model } : {}),
    ...(runnerCommand ? { runnerCommand } : {}),
    ...(farmslotCommand ? { farmslotCommand } : {}),
  };
}

export function normalizeRawProjectDebrief(
  raw: RawProjectJson['debrief'],
  projectConfig = 'project.json',
): ProjectConfig['debrief'] | undefined {
  return parseProjectDebriefConfig(raw, projectConfig);
}

export function normalizeRawProjectPrepare(
  raw: RawProjectJson['prepare'],
  projectName?: string,
): ProjectConfig['prepare'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const profilesRaw = raw.profiles;
  const profiles: NonNullable<NonNullable<ProjectConfig['prepare']>['profiles']> = {};
  for (const [name, profile] of Object.entries(profilesRaw ?? {})) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
    const phases = Array.isArray(profile.phases)
      ? profile.phases.filter((p): p is PreparePhase =>
          (PREPARE_PHASES as readonly string[]).includes(String(p)),
        )
      : [];
    if (phases.length === 0) {
      // The fleet-status read path is lenient (unlike validatePrepareConfig in
      // loadProjectVars) — surface the drop so a phase typo doesn't just make
      // profile pills vanish from the wizard with no feedback.
      console.warn(
        `[config] project ${projectName ?? '<unknown>'}: prepare.profiles.${name} has no valid phases, skipping`,
      );
      continue;
    }
    const pinnedKind = PREPARE_PINNED_KINDS.find((kind) => kind === profile.pinned_kind);
    profiles[name] = {
      phases,
      ...(typeof profile.label === 'string' ? { label: profile.label } : {}),
      ...(typeof profile.description === 'string' ? { description: profile.description } : {}),
      ...(profile.hooks && typeof profile.hooks === 'object' && !Array.isArray(profile.hooks)
        ? { hooks: profile.hooks }
        : {}),
      ...(Array.isArray(profile.requires)
        ? {
            requires: profile.requires.filter((r): r is PrepareRequirement =>
              (PREPARE_REQUIREMENTS as readonly string[]).includes(String(r)),
            ),
          }
        : {}),
      ...(typeof profile.fallback === 'string' ? { fallback: profile.fallback } : {}),
      ...(pinnedKind ? { pinnedKind } : {}),
    };
  }
  const normalizeCore = (): NonNullable<ProjectConfig['prepare']>['core'] | undefined => {
    const profile = raw.core;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return undefined;
    const phases = Array.isArray(profile.phases)
      ? profile.phases.filter((phase): phase is PreparePhase =>
          (PREPARE_PHASES as readonly string[]).includes(String(phase)),
        )
      : [];
    if (phases.length === 0) return undefined;
    return {
      phases,
      ...(typeof profile.label === 'string' ? { label: profile.label } : {}),
      ...(typeof profile.description === 'string' ? { description: profile.description } : {}),
      ...(profile.hooks && typeof profile.hooks === 'object' && !Array.isArray(profile.hooks)
        ? { hooks: profile.hooks }
        : {}),
    };
  };
  const core = normalizeCore();
  if (!core && Object.keys(profiles).length === 0) return undefined;
  return {
    ...(core ? { core } : {}),
    ...(typeof raw.compatibility_profile === 'string'
      ? { compatibilityProfile: raw.compatibility_profile }
      : {}),
    ...(typeof raw.default === 'string' ? { default: raw.default } : {}),
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    ...normalizePinnedProfiles(raw.pinned_profiles),
  };
}

function normalizePinnedProfiles(
  raw: NonNullable<RawProjectJson['prepare']>['pinned_profiles'],
): Pick<NonNullable<ProjectConfig['prepare']>, 'pinnedProfiles'> {
  const names = (list: unknown): string[] | undefined =>
    Array.isArray(list)
      ? list.filter((name): name is string => typeof name === 'string')
      : undefined;
  if (Array.isArray(raw)) return { pinnedProfiles: names(raw) ?? [] };
  if (!raw || typeof raw !== 'object') return {};
  const perPlatform: Record<string, string[]> = {};
  for (const [platform, list] of Object.entries(raw)) {
    const listed = names(list);
    if (listed) perPlatform[platform] = listed;
  }
  return { pinnedProfiles: perPlatform };
}

function normalizePostureRetentionMap(
  raw: Record<string, string> | undefined,
): Partial<Record<'operator-wait' | 'terminal', 'retain' | 'warm' | 'stop'>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const normalized: Partial<Record<'operator-wait' | 'terminal', 'retain' | 'warm' | 'stop'>> = {};
  for (const boundary of POSTURE_RETENTION_BOUNDARIES) {
    const value = raw[boundary];
    if (POSTURE_RETENTIONS.includes(value as (typeof POSTURE_RETENTIONS)[number])) {
      normalized[boundary] = value as 'retain' | 'warm' | 'stop';
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeRawRuntimeCapabilities(
  raw: RawProjectJson['runtime_capabilities'],
): ProjectConfig['runtimeCapabilities'] | undefined {
  const providersRaw = raw?.providers;
  if (!providersRaw || typeof providersRaw !== 'object' || Array.isArray(providersRaw)) {
    return undefined;
  }
  const providers: NonNullable<ProjectConfig['runtimeCapabilities']>['providers'] = {};
  for (const [id, provider] of Object.entries(providersRaw)) {
    if (!provider?.actions || !provider.cost || !provider.label || !provider.version) continue;
    const normalizeAction = (ref: RawRuntimeCapabilityActionRef) =>
      ref.kind === 'resource'
        ? {
            kind: 'resource' as const,
            resourceId: ref.resource_id!,
            action: ref.action as 'boot' | 'health' | 'shutdown' | 'relaunch',
          }
        : {
            kind: 'slot-action' as const,
            actionId: 'action_id' in ref ? ref.action_id! : '',
          };
    providers[id] = {
      label: provider.label,
      ...(provider.description ? { description: provider.description } : {}),
      version: provider.version,
      dependencies: [...(provider.dependencies ?? [])],
      sharePolicy: provider.share_policy as 'exclusive' | 'shared',
      cost: {
        class: provider.cost.class as 'low' | 'medium' | 'high',
        resources: (provider.cost.resources ?? []).map((resource) => ({
          id: resource.id!,
          access: resource.access as 'exclusive' | 'shared',
          ...(resource.capacity !== undefined ? { capacity: resource.capacity } : {}),
          ...(resource.binding === 'recording-target' ? { binding: resource.binding } : {}),
          ...(resource.kind
            ? { kind: resource.kind as 'port' | 'device' | 'process' | 'service' | 'other' }
            : {}),
          // Defaulted HERE so every catalog entry carries an explicit scope and
          // nothing downstream has to re-apply the default. An unknown value is
          // dropped to `slot` rather than passed through: the schema already
          // rejects it, and a scope nobody understands must not silently widen
          // one project's claim across the fleet.
          scope: isRuntimeCapabilityClaimScope(resource.scope) ? resource.scope : 'slot',
        })),
      },
      ...(provider.parameters ? { parameters: provider.parameters } : {}),
      actions: {
        acquire: normalizeAction(provider.actions.acquire!),
        health: normalizeAction(provider.actions.health!),
        release: normalizeAction(provider.actions.release!),
      },
      // Absent stays absent so the manifest resolver still derives the claim
      // from the action refs; an empty array is preserved as the explicit
      // "touches no watched resource" declaration.
      ...(Array.isArray(provider.affected_resources)
        ? {
            affectedResources: provider.affected_resources.map((claim) => ({
              resourceId: claim.resource_id!,
              ownership: (claim.ownership ?? 'capability') as RuntimeCapabilityAffectedOwnership,
              releaseEffect: (claim.release_effect ??
                'stop') as RuntimeCapabilityAffectedReleaseEffect,
            })),
          }
        : {}),
      releaseEffects: [...(provider.release_effects ?? [])],
      ...(provider.keep_warm_ms !== undefined ? { keepWarmMs: provider.keep_warm_ms } : {}),
      ...(normalizePostureRetentionMap(provider.retention)
        ? { retention: normalizePostureRetentionMap(provider.retention)! }
        : {}),
    };
  }
  if (Object.keys(providers).length === 0) return undefined;
  const defaults = normalizePostureRetentionMap(raw?.posture?.defaults);
  const hostPressureAdmission = normalizeRawHostPressureAdmission(raw?.host_pressure_admission);
  return {
    providers,
    ...(defaults ? { posture: { defaults } } : {}),
    ...(hostPressureAdmission ? { hostPressureAdmission } : {}),
  };
}

/**
 * Absent stays absent: the gateway applies the `off` default itself, so a
 * project that never declared the block is distinguishable from one that
 * opted out explicitly. An unrecognized mode is dropped rather than passed
 * through — `validateHostPressureAdmission` already rejects it, and a mode
 * nobody understands must never fall through as an enforcing one.
 */
export function normalizeRawHostPressureAdmission(
  raw: NonNullable<RawProjectJson['runtime_capabilities']>['host_pressure_admission'],
): ProjectHostPressureAdmissionConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!HOST_PRESSURE_ADMISSION_MODES.includes(raw.mode as HostPressureAdmissionMode)) {
    return undefined;
  }
  const positive = (value: number | undefined, max?: number): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 && (!max || value <= max)
      ? value
      : undefined;
  const load1 = positive(raw.load1_critical_multiplier);
  const cpu = positive(raw.cpu_critical_percent, 100);
  const memory = positive(raw.memory_critical_percent, 100);
  const disk = positive(raw.disk_critical_percent, 100);
  return {
    mode: raw.mode as HostPressureAdmissionMode,
    ...(load1 !== undefined ? { load1CriticalMultiplier: load1 } : {}),
    ...(cpu !== undefined ? { cpuCriticalPercent: cpu } : {}),
    ...(memory !== undefined ? { memoryCriticalPercent: memory } : {}),
    ...(disk !== undefined ? { diskCriticalPercent: disk } : {}),
  };
}

export function normalizeRawProjectAutoRecovery(
  raw: RawProjectJson['auto_recovery'],
): ProjectConfig['autoRecovery'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return {
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(Number.isInteger(raw.maxAttempts) ? { maxAttempts: raw.maxAttempts } : {}),
    ...(Array.isArray(raw.allowedSteps)
      ? {
          allowedSteps: raw.allowedSteps.filter((v: unknown): v is string => typeof v === 'string'),
        }
      : {}),
    ...(Array.isArray(raw.allowedCategories)
      ? {
          allowedCategories: raw.allowedCategories.filter(
            (v: unknown): v is any => typeof v === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(raw.disabled_patterns)
      ? {
          disabledPatterns: raw.disabled_patterns.filter(
            (v: unknown): v is string => typeof v === 'string',
          ),
        }
      : {}),
    ...(raw.llm && typeof raw.llm === 'object' && !Array.isArray(raw.llm)
      ? {
          llm: {
            ...(typeof raw.llm.enabled === 'boolean' ? { enabled: raw.llm.enabled } : {}),
            ...(typeof raw.llm.dailyUsdCap === 'number' && Number.isFinite(raw.llm.dailyUsdCap)
              ? { dailyUsdCap: raw.llm.dailyUsdCap }
              : {}),
            ...(Number.isInteger(raw.llm.timeoutMs) ? { timeoutMs: raw.llm.timeoutMs } : {}),
          },
        }
      : {}),
  };
}

// ─── getProjectField ───

export function getProjectField(projectJson: RawProjectJson, dotpath: string): string {
  const raw = getProjectFieldRaw(projectJson, dotpath);
  if (typeof raw === 'string') return raw;
  // Numbers and booleans stringify. Returning '' for them made every numeric
  // project.json field invisible to shell callers, which read this through
  // `farmslot internal project-field` and then apply `${VAR:-<default>}` — so a
  // configured value silently lost to a hardcoded default. metamask-extension-farm
  // sets timeouts.build_manifest_s=600 and preflight used 180 for every build.
  // Objects and arrays stay '' on purpose: they have no single shell value.
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : '';
  if (typeof raw === 'boolean') return String(raw);
  return '';
}

export function getProjectFieldRaw(projectJson: RawProjectJson, dotpath: string): unknown {
  let current: unknown = projectJson;
  for (const key of dotpath.split('.')) {
    if (current && typeof current === 'object') {
      current = (current as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Canonical project runtime namespace, shared by loaders and lifecycle consumers. */
export function resolveProjectRuntimeDirName(projectJson: RawProjectJson): string {
  return getProjectField(projectJson, 'paths.runtime_dir') || '.agent';
}

/** Worker-repo task root: `task_dir` overrides `paths.artifact_dir`, then protocol default. */
export function resolveProjectTaskDirName(projectJson: RawProjectJson): string {
  const explicit = getProjectField(projectJson, 'task_dir');
  if (explicit) return explicit;
  const artifactDir = getProjectField(projectJson, 'paths.artifact_dir');
  if (artifactDir) return artifactDir;
  return DEFAULT_TASK_DIR;
}

export function isMockModeProject(projectJson?: RawProjectJson | null): boolean {
  return Boolean(projectJson?.external?.mock_mode);
}

export { ORCHESTRATOR_TASK_DIR } from '@farmslot/protocol/node/farm-layout';

/** The flow dir under a project's task root that holds eval experiment roots. */
export const EVAL_TASK_FLOW = 'evals';

/** Where the gateway keeps a project's run task folders (the protocol farm layout). */
export function getOrchestratorTaskRoot(
  projectName: string,
  projectJson?: RawProjectJson | null,
): string {
  return orchestratorTaskRoot(currentFarmLayout(), projectName, isMockModeProject(projectJson));
}

/** The non-mock task root of every project dir (see listProjectTaskRoots), for gateway scans. */
export function projectTaskRoots(): Promise<ProjectTaskRoot[]> {
  return listProjectTaskRoots(currentFarmLayout());
}

export function resolveTaskRelDir(
  taskFile: string,
  taskRoot: string,
  taskFilename = 'TASK.md',
): string | null {
  const normalizedTaskRoot = path.resolve(taskRoot);
  const normalizedTaskFile = path.resolve(taskFile);
  if (path.basename(normalizedTaskFile) !== taskFilename) return null;
  const relativeTaskPath = path.relative(normalizedTaskRoot, normalizedTaskFile);
  if (
    relativeTaskPath === '..' ||
    relativeTaskPath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTaskPath)
  ) {
    return null;
  }
  const relativeTaskDir = path.dirname(relativeTaskPath);
  return relativeTaskDir === '.' ? '' : relativeTaskDir;
}

// ─── Resolve task directory paths for a slot ───

export interface TaskPaths {
  vars: SlotVars;
  /** Project task dir name the paths were resolved against (e.g. `temp/tasks`). */
  taskDirName: string;
  taskDir: string;
  taskMdPath: string;
  signalPath: string;
}

/** Slot.taskFile should be `fix/foo`, not `temp/tasks/fix/foo/TASK.md`. */
export function normalizeSlotTaskRel(taskFile: string, taskDirName: string): string {
  let rel = taskFile.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = rel.split('/').pop() ?? '';
  if (/\.(md|json)$/i.test(base)) {
    rel = rel.slice(0, Math.max(0, rel.length - base.length - 1));
  }
  const dir = taskDirName.replace(/\\/g, '/');
  if (rel === dir) return '';
  if (rel.startsWith(`${dir}/`)) rel = rel.slice(dir.length + 1);
  return rel;
}

export async function resolveTaskPaths(slotId: string, taskFile: string): Promise<TaskPaths> {
  const vars = await loadSlotVars(slotId);
  let taskDirName = DEFAULT_TASK_DIR;
  try {
    const pv = await loadProjectVars(vars.projectName);
    taskDirName = resolveProjectTaskDirName(pv.projectJson);
  } catch {
    /* use default */
  }
  const rel = normalizeSlotTaskRel(taskFile, taskDirName);
  const taskDir = path.join(vars.remoteRepo, taskDirName, rel);
  return {
    vars,
    taskDirName,
    taskDir,
    taskMdPath: path.join(taskDir, 'TASK.md'),
    signalPath: path.join(taskDir, 'SIGNAL.json'),
  };
}

// ─── Re-export paths for external use ───

export { farmslotRoot, currentPoolDir as poolDirectory, currentProjectsDir as projectsDirectory };
