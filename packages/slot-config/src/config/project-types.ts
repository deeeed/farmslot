import {
  type AutoFailoverPolicy,
  type FlowType,
  type PhysicalDeviceSlotPolicy,
  type PrivacyTier,
  type ProjectConfig,
  type ProjectExecutionTemplatesConfig,
  type ProjectQaConfig,
  type ProjectWorkflowDefaults,
  type RequiredSkillsConfig,
  type ReviewMode,
  type ReviewWorkspaceSupportConfig,
} from '@farmslot/protocol';
import { type ReviewApprovalPolicy } from '@farmslot/protocol/review-approval-policy.cjs';

import { type ProjectOwnedPath } from '../owned-paths.js';
import { type ProjectSourceContext } from '../source-binding.js';

import type {
  RawProjectPrepareConfig,
  RawRuntimeCapabilitiesConfig,
  RawSlotActionDefinition,
} from './project-runtime-types.js';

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
  /** ADR-080 Part B: isolation policies `shared_resources` entries name. */
  isolation_policies?: Record<string, unknown>;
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
      /**
       * Browser resources only. `false` when the project's own provider launches
       * and adopts this browser: a blind capsule trial then gets no
       * gateway-started browser on its capsule CDP port.
       */
      blindTrialBrowser?: false;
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
  privacy_tier?: PrivacyTier;
  auto_failover?: AutoFailoverPolicy;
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
  prepare?: RawProjectPrepareConfig;
  runtime_capabilities?: RawRuntimeCapabilitiesConfig;
  /** ADR-090 profiles; parsed by `parseProjectComputerUse`. */
  computer_use?: Record<string, object>;
  recipe_timeout?: number;
  // Project-level safety-tier policy (ADR-023 §3). Applied at run create time
  // when neither the dispatch params nor a parent run supplies an explicit
  // tier. Projects running established agents on trusted machines opt into
  // 'full-auto' or 'dangerous'; fresh or audited projects leave this unset
  // to inherit the runner's intrinsic 'sandboxed' fallback.
  default_safety_tier?: 'sandboxed' | 'full-auto' | 'dangerous';
  /** ADR-088: dev runs a lead session creates without a mode become lead-driven. */
  default_lead_run_mode?: 'interactive';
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
