import path from 'node:path';

import {
  DEFAULT_EXPLORE_MAX_TURNS,
  executeExploreQuery,
  type ExploreSpawnFn,
  MAX_EXPLORE_TURNS,
} from './explore.js';
import { applyContextImageBudget, type ImageContextBudgetOptions } from './image-context-budget.js';
import {
  ALLOWED_MARK_SUBCOMMANDS,
  type MarkCommandInput,
  normalizeMarkToolArgs,
  runMarkCommand,
} from './mark.js';
import {
  formatStatsSnapshot,
  isObservabilityUiEnabled,
  ObservabilityUiController,
} from './observability-ui.js';
import type {
  PiBeforeAgentStartEvent,
  PiExtensionAPI,
  PiExtensionContext,
  PiJsonSchemaObject,
  PiToolResult,
} from './pi-types.js';
import {
  type EnvRecord,
  isSubagentEnabled,
  PI_EXTENSION_PROFILE_ID,
  resolvePiExtensionProfile,
  SUBAGENT_FLAG_NAME,
} from './profile.js';
import {
  buildTaskAnchor,
  expandTildePath,
  inspectTaskWorkspace,
  isTrustedTaskDirResolution,
  MAX_TASK_ANCHOR_BYTES,
  type ResolveTaskDirOptions,
  TASK_DIR_FLAG_NAME,
  TASKS_ROOT_FLAG_NAME,
  type TaskWorkspaceSnapshot,
} from './task-workspace.js';
import { LiveTelemetryTracker } from './telemetry.js';
import { sanitizeToolResultEvent } from './tool-output-sanitize.js';

export const TASK_ANCHOR_SECTION_KEY = 'farmslot_task_anchor' as const;
export const TASK_ANCHOR_CUSTOM_TYPE = 'farmslot-task-anchor' as const;
export const MARK_PROMPT_GUIDELINE =
  'Prefer farmslot_mark over raw shell ./mark commands and never hand-edit SIGNAL.json.' as const;

export interface CreateFarmslotPiExtensionOptions {
  env?: EnvRecord;
  maxAnchorBytes?: number;
  imageContextBudget?: ImageContextBudgetOptions | false;
  agentBinary?: string;
  harnessBinary?: string;
  piBinary?: string;
  guardExtensionPath?: string;
  spawnExploreProcess?: ExploreSpawnFn;
  now?: () => number;
  uiRefreshIntervalMs?: number;
}

const TASK_STATUS_PARAMETERS: PiJsonSchemaObject = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const MARK_PARAMETERS: PiJsonSchemaObject = {
  type: 'object',
  properties: {
    subcommand: {
      type: 'string',
      enum: [...ALLOWED_MARK_SUBCOMMANDS],
      description:
        'Validated mark verb: start, step, done, complete, blocked, no-change, wait, resume, note, or phase.',
    },
    step: {
      type: 'integer',
      minimum: 1,
      maximum: 9999,
      description:
        'Positive 1-based checklist step number (required for subcommand="step", optional for done/note).',
    },
    reason: {
      type: 'string',
      description: 'Short explanation for step, blocked, no-change, wait, or phase.',
    },
    skip: {
      type: 'string',
      description: 'Waiver reason for an [OPTIONAL] step (cannot be combined with reason).',
    },
    message: {
      type: 'string',
      description: 'Note text for subcommand="note" (or fallback reason).',
    },
    phase: {
      type: 'string',
      description: 'Safe phase name for subcommand="phase" (supported by custom ./mark shims).',
    },
    who: {
      type: 'string',
      description: 'Operator identifier for subcommand="wait".',
    },
    markLast: {
      type: 'boolean',
      description: 'Pass --mark-last to complete, done, blocked, or no-change.',
    },
    noReview: {
      type: 'boolean',
      description: 'Pass --no-review to complete or done.',
    },
    skipLearnings: {
      type: 'boolean',
      description: 'Pass --skip-learnings to complete, done, or no-change.',
    },
    skipChecklist: {
      type: 'boolean',
      description: 'Pass --skip-checklist to complete, done, or no-change.',
    },
    alreadyFixed: {
      type: 'boolean',
      description: 'Pass --already-fixed to no-change.',
    },
  },
  required: ['subcommand'],
  additionalProperties: false,
};

const EXPLORE_PARAMETERS: PiJsonSchemaObject = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        'Focused read-only exploration question scoped to the current workspace checkout.',
    },
    scopePath: {
      type: 'string',
      description:
        'Optional relative subdirectory inside the workspace checkout (defaults to "."). Paths outside the workspace are refused.',
    },
    maxTurns: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_EXPLORE_TURNS,
      description: `Maximum turns for the subagent (default ${DEFAULT_EXPLORE_MAX_TURNS}, hard cap ${MAX_EXPLORE_TURNS}).`,
    },
  },
  required: ['query'],
  additionalProperties: false,
};

function textToolResult<TDetails>(
  text: string,
  details: TDetails,
  isError = false,
): PiToolResult<TDetails> {
  return {
    content: [{ type: 'text', text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function formatStatusBadge(snapshot: TaskWorkspaceSnapshot): string {
  const progress =
    snapshot.totalSteps > 0 ? `${snapshot.completedSteps}/${snapshot.totalSteps}` : 'active';
  const status = snapshot.signal?.status ?? snapshot.progress?.status;
  return status ? `farmslot ${progress} (${status})` : `farmslot ${progress}`;
}

function updateUiStatus(
  ctx: PiExtensionContext,
  snapshot: TaskWorkspaceSnapshot | null,
  env: EnvRecord,
): void {
  if (!ctx.hasUI || !ctx.ui?.setStatus || !isObservabilityUiEnabled(env)) return;
  ctx.ui.setStatus('farmslot', snapshot ? formatStatusBadge(snapshot) : undefined);
}

function isFlagEnabled(pi: PiExtensionAPI): boolean {
  return pi.getFlag?.(SUBAGENT_FLAG_NAME) === true;
}

function getStringFlag(pi: PiExtensionAPI, name: string): string | undefined {
  const value = pi.getFlag?.(name);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type ExplicitTaskDirOverrides = Pick<
  ResolveTaskDirOptions,
  'commandTaskDir' | 'flagTaskDir' | 'flagTasksRoot'
>;

/**
 * Only inject or inspect discovered task workspaces (root walks, generic `TASK_DIR`,
 * `FARMSLOT_TASKS_ROOT` / `--farmslot-tasks-root`, `project.json`, `.task`,
 * `temp/tasks`, `.farmslot/tasks`) when Pi explicitly trusts the checkout
 * (`ctx.isProjectTrusted() === true`). Direct, exact operator-explicit task dirs
 * (`/farmslot-task path`, `--farmslot-task-dir`, `FARMSLOT_TASK_DIR`,
 * `FARMSLOT_TASK_FILE` with direct marker files) are permitted before project trust.
 */
function inspectTrustedTaskWorkspace(
  ctx: PiExtensionContext,
  env: EnvRecord,
  taskDirOptions: ExplicitTaskDirOverrides = {},
): TaskWorkspaceSnapshot | null {
  const projectTrusted = ctx.isProjectTrusted?.() === true;
  const snapshot = inspectTaskWorkspace(ctx.cwd, env, {
    ...taskDirOptions,
    projectTrusted,
  });
  if (!snapshot) return null;
  return isTrustedTaskDirResolution(
    {
      source: snapshot.taskDirSource,
      resolutionMode: snapshot.taskDirResolutionMode,
    },
    projectTrusted,
  )
    ? snapshot
    : null;
}

type ParsedTaskCommand =
  | { kind: 'toggle' }
  | { kind: 'set-enabled'; enabled: boolean }
  | { kind: 'set-path'; dir: string }
  | { kind: 'clear-path' }
  | { kind: 'invalid' };

function stripMatchingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

const ENABLE_TASK_ARGS = new Set(['on', 'show', 'enable', '1', 'true']);
const DISABLE_TASK_ARGS = new Set(['off', 'hide', 'disable', '0', 'false']);

function parseTaskCommandArg(rawArgs: string): ParsedTaskCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'toggle' };
  const normalized = trimmed.toLowerCase();
  if (ENABLE_TASK_ARGS.has(normalized)) return { kind: 'set-enabled', enabled: true };
  if (DISABLE_TASK_ARGS.has(normalized)) return { kind: 'set-enabled', enabled: false };
  const pathMatch = trimmed.match(/^path(?:\s+([\s\S]+))?$/i);
  if (!pathMatch) return { kind: 'invalid' };
  const rawTarget = (pathMatch[1] ?? '').trim();
  if (!rawTarget) return { kind: 'invalid' };
  if (rawTarget.toLowerCase() === 'clear') return { kind: 'clear-path' };
  const dir = stripMatchingQuotes(rawTarget);
  return dir ? { kind: 'set-path', dir } : { kind: 'invalid' };
}

function formatTaskProgressSummary(snapshot: TaskWorkspaceSnapshot): string {
  return snapshot.totalSteps > 0
    ? `${snapshot.completedSteps}/${snapshot.totalSteps} steps`
    : 'active';
}

export function createFarmslotPiExtension(
  options: CreateFarmslotPiExtensionOptions = {},
): (pi: PiExtensionAPI) => void {
  return function farmslotPiExtension(pi: PiExtensionAPI): void {
    const getEnv = (): EnvRecord => options.env ?? process.env;
    const maxAnchorBytes = options.maxAnchorBytes ?? MAX_TASK_ANCHOR_BYTES;
    const telemetry = new LiveTelemetryTracker({ now: options.now });
    const uiController = new ObservabilityUiController({
      tracker: telemetry,
      getEnv,
      refreshIntervalMs: options.uiRefreshIntervalMs,
    });
    let exploreToolRegistered = false;
    let pendingPostResetReason: string | null = null;
    let commandTaskDirOverride: string | null = null;

    const getTaskDirOptions = (): ExplicitTaskDirOverrides => ({
      commandTaskDir: commandTaskDirOverride,
      flagTaskDir: getStringFlag(pi, TASK_DIR_FLAG_NAME),
      flagTasksRoot: getStringFlag(pi, TASKS_ROOT_FLAG_NAME),
    });

    const refreshTaskSurface = (ctx: PiExtensionContext): TaskWorkspaceSnapshot | null => {
      const env = getEnv();
      const snapshot = inspectTrustedTaskWorkspace(ctx, env, getTaskDirOptions());
      updateUiStatus(ctx, snapshot, env);
      uiController.updateTaskWidget(ctx, snapshot);
      return snapshot;
    };

    pi.registerFlag?.(SUBAGENT_FLAG_NAME, {
      type: 'boolean',
      default: false,
      description:
        'Opt in to the bounded read-only farmslot_explore subagent (equivalent to FARMSLOT_PI_SUBAGENT=1).',
    });

    pi.registerFlag?.(TASK_DIR_FLAG_NAME, {
      type: 'string',
      description:
        'Explicit Farmslot task directory or tasks root (overrides auto-discovery; works before project trust).',
    });

    pi.registerFlag?.(TASKS_ROOT_FLAG_NAME, {
      type: 'string',
      description:
        'Configured Farmslot tasks root directory or delimited list of roots (e.g. temp/tasks,.task).',
    });

    const registerExploreToolIfAllowed = (flagEnabled: boolean): void => {
      if (exploreToolRegistered) return;
      if (!isSubagentEnabled(getEnv(), flagEnabled)) return;
      exploreToolRegistered = true;

      pi.registerTool({
        name: 'farmslot_explore',
        label: 'Farmslot explore',
        description:
          'Run a bounded, read-only exploration sub-query strictly inside the current workspace checkout ' +
          '(read/grep/find/ls only, depth=1, in-process confinement guard, hard turn and output caps).',
        promptSnippet:
          'Run a bounded read-only workspace exploration sub-query (depth=1, read/grep/find/ls only).',
        promptGuidelines: [
          'Use farmslot_explore only for focused read-only codebase questions inside the current workspace.',
        ],
        parameters: EXPLORE_PARAMETERS,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          try {
            const query = typeof params.query === 'string' ? params.query : '';
            const scopePath = typeof params.scopePath === 'string' ? params.scopePath : undefined;
            const maxTurns = typeof params.maxTurns === 'number' ? params.maxTurns : undefined;
            const result = await executeExploreQuery(
              { query, scopePath, maxTurns },
              {
                workspaceRoot: ctx.cwd,
                env: getEnv(),
                flagEnabled: isFlagEnabled(pi),
                piBinary: options.piBinary,
                guardExtensionPath: options.guardExtensionPath,
                provider: ctx.model?.provider,
                model: ctx.model?.id,
                signal: signal ?? ctx.signal,
                spawnProcess: options.spawnExploreProcess,
              },
            );
            return textToolResult(result.output, result, !result.ok);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return textToolResult(message, { ok: false, error: message }, true);
          }
        },
      });
    };

    pi.registerTool({
      name: 'farmslot_task_status',
      label: 'Farmslot task status',
      description:
        'Inspect the current Farmslot task workspace (TASK.md header, checklist progress, progress.json, recent SIGNAL.json, and ./mark path). Read-only.',
      promptSnippet: 'Inspect current Farmslot task status, checklist step, and recent signal.',
      parameters: TASK_STATUS_PARAMETERS,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const env = getEnv();
        const snapshot = inspectTrustedTaskWorkspace(ctx, env, getTaskDirOptions());
        const profile = resolvePiExtensionProfile(env, isFlagEnabled(pi));
        if (!snapshot) {
          return textToolResult(
            'No Farmslot task workspace detected. Configure FARMSLOT_TASK_DIR, TASK_DIR, FARMSLOT_TASKS_ROOT, --farmslot-task-dir / --farmslot-tasks-root, /farmslot-task path <dir>, or project.json task_dir (auto-discovers trusted temp/tasks, .task, and .farmslot/tasks).',
            { inTaskWorkspace: false, profile },
          );
        }

        const payload = {
          inTaskWorkspace: true,
          profile,
          ...snapshot,
        };
        return textToolResult(JSON.stringify(payload, null, 2), payload);
      },
    });

    pi.registerTool({
      name: 'farmslot_mark',
      label: 'Farmslot mark',
      description:
        'Validated, shell-injection-safe wrapper for Farmslot ./mark (or farmslot-agent / mm-harness checklist mark fallback). ' +
        'Use subcommand="step" with step=N for checklist progress, "blocked"/"no-change" with reason, or "complete"/"done" at task closeout.',
      promptSnippet:
        'Update Farmslot task checklist/signal safely via ./mark without shell interpolation.',
      parameters: MARK_PARAMETERS,
      prepareArguments: normalizeMarkToolArgs,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        try {
          const params = normalizeMarkToolArgs(rawParams);
          const input: MarkCommandInput = {
            subcommand: typeof params.subcommand === 'string' ? params.subcommand : '',
            step:
              typeof params.step === 'number' || typeof params.step === 'string'
                ? params.step
                : undefined,
            reason: typeof params.reason === 'string' ? params.reason : undefined,
            skip: typeof params.skip === 'string' ? params.skip : undefined,
            message: typeof params.message === 'string' ? params.message : undefined,
            phase: typeof params.phase === 'string' ? params.phase : undefined,
            who: typeof params.who === 'string' ? params.who : undefined,
            markLast: typeof params.markLast === 'boolean' ? params.markLast : undefined,
            noReview: typeof params.noReview === 'boolean' ? params.noReview : undefined,
            skipLearnings:
              typeof params.skipLearnings === 'boolean' ? params.skipLearnings : undefined,
            skipChecklist:
              typeof params.skipChecklist === 'boolean' ? params.skipChecklist : undefined,
            alreadyFixed:
              typeof params.alreadyFixed === 'boolean' ? params.alreadyFixed : undefined,
          };

          const result = await runMarkCommand(input, {
            cwd: ctx.cwd,
            env: getEnv(),
            taskDirOptions: getTaskDirOptions(),
            projectTrusted: ctx.isProjectTrusted?.() === true,
            signal: signal ?? ctx.signal,
            agentBinary: options.agentBinary,
            harnessBinary: options.harnessBinary,
          });

          refreshTaskSurface(ctx);

          const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
          const summary =
            output ||
            (result.ok
              ? `Marked (${result.args.join(' ')})`
              : `Mark failed with exit code ${String(result.exitCode)}`);

          return textToolResult(summary, result, !result.ok);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return textToolResult(message, { ok: false, error: message }, true);
        }
      },
    });

    // Register opt-in explore subagent at load time when FARMSLOT_PI_SUBAGENT=1.
    registerExploreToolIfAllowed(false);

    pi.registerCommand?.('farmslot-status', {
      description: 'Show active @farmslot/pi-extension profile and current task anchor summary',
      handler: (_args, ctx) => {
        const env = getEnv();
        const profile = resolvePiExtensionProfile(env, isFlagEnabled(pi));
        const snapshot = inspectTrustedTaskWorkspace(ctx, env, getTaskDirOptions());
        const message = snapshot
          ? `${profile.variant} (${profile.version})\n${buildTaskAnchor(snapshot, maxAnchorBytes)}`
          : `${profile.variant} (${profile.version}) — no active Farmslot task workspace`;
        ctx.ui?.notify?.(message, 'info');
      },
    });

    pi.registerCommand?.('farmslot-task', {
      description:
        'Toggle the live Farmslot task widget or bind a task path ([on|off|path <dir>|path clear])',
      handler: (args, ctx) => {
        const parsed = parseTaskCommandArg(args);
        if (parsed.kind === 'invalid') {
          ctx.ui?.notify?.('Usage: /farmslot-task [on|off|path <dir>|path clear]', 'warning');
          return;
        }
        if (parsed.kind === 'set-path') {
          commandTaskDirOverride = parsed.dir;
          const snapshot = refreshTaskSurface(ctx);
          if (snapshot) {
            ctx.ui?.notify?.(
              `Farmslot task bound to ${snapshot.taskDir} (${formatTaskProgressSummary(snapshot)}).`,
              'info',
            );
          } else {
            const resolvedTarget = path.resolve(ctx.cwd, expandTildePath(parsed.dir, getEnv()));
            ctx.ui?.notify?.(
              `Farmslot task path set to ${resolvedTarget}, but no trusted task workspace markers were found there yet (use /farmslot-task path clear to reset).`,
              'warning',
            );
          }
          return;
        }
        if (parsed.kind === 'clear-path') {
          commandTaskDirOverride = null;
          const snapshot = refreshTaskSurface(ctx);
          if (snapshot) {
            ctx.ui?.notify?.(
              `Cleared manual Farmslot task path; auto-discovered ${snapshot.taskDir} (${formatTaskProgressSummary(snapshot)}).`,
              'info',
            );
          } else {
            ctx.ui?.notify?.(
              'Cleared manual Farmslot task path (no active trusted Farmslot task workspace auto-discovered).',
              'info',
            );
          }
          return;
        }

        const env = getEnv();
        if (!isObservabilityUiEnabled(env)) {
          ctx.ui?.notify?.(
            'Farmslot Pi observability UI is disabled via FARMSLOT_PI_UI=0.',
            'info',
          );
          return;
        }
        const nextEnabled =
          parsed.kind === 'toggle' ? !uiController.isTaskWidgetEnabled() : parsed.enabled;
        const snapshot = inspectTrustedTaskWorkspace(ctx, env, getTaskDirOptions());
        uiController.setTaskWidgetEnabled(nextEnabled, ctx, snapshot);

        if (!nextEnabled) {
          ctx.ui?.notify?.('Farmslot task widget hidden.', 'info');
          return;
        }
        if (snapshot) {
          ctx.ui?.notify?.(
            `Farmslot task widget enabled (${formatTaskProgressSummary(snapshot)}).`,
            'info',
          );
        } else {
          ctx.ui?.notify?.(
            'Farmslot task widget enabled (no active trusted Farmslot task workspace in cwd).',
            'info',
          );
        }
      },
    });

    pi.registerCommand?.('farmslot-stats', {
      description:
        'Show live Pi observability stats (tok/s, TTFT, context, cache, cost, active tools, task progress)',
      handler: (_args, ctx) => {
        const stats = telemetry.getSnapshot(ctx);
        const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv(), getTaskDirOptions());
        ctx.ui?.notify?.(formatStatsSnapshot(stats, snapshot), 'info');
      },
    });

    pi.on('session_start', (event, ctx) => {
      registerExploreToolIfAllowed(isFlagEnabled(pi));
      pendingPostResetReason = null;
      if (event.reason === 'new') {
        commandTaskDirOverride = null;
      }
      telemetry.reset(ctx.sessionManager?.getEntries?.(), ctx);
      uiController.mountFooterIfEnabled(ctx);
      refreshTaskSurface(ctx);
    });

    pi.on('session_shutdown', () => {
      uiController.dispose();
    });

    pi.on('before_agent_start', (event: PiBeforeAgentStartEvent, ctx) => {
      telemetry.syncContextMetadata(ctx);
      uiController.mountFooterIfEnabled(ctx);
      const snapshot = refreshTaskSurface(ctx);
      const guidelines = event.systemPromptOptions.promptGuidelines;
      if (!snapshot) {
        delete event.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY];
        if (Array.isArray(guidelines)) {
          for (let i = guidelines.length - 1; i >= 0; i -= 1) {
            if (guidelines[i] === MARK_PROMPT_GUIDELINE) {
              guidelines.splice(i, 1);
            }
          }
        }
        return;
      }
      // `buildTaskAnchor` embeds the mark/SIGNAL.json rule inside the bounded anchor section,
      // and we also mirror it onto `promptGuidelines` when the host supplies a mutable array.
      event.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY] = buildTaskAnchor(
        snapshot,
        maxAnchorBytes,
      );
      if (Array.isArray(guidelines) && !guidelines.includes(MARK_PROMPT_GUIDELINE)) {
        guidelines.push(MARK_PROMPT_GUIDELINE);
      }
    });

    pi.on('agent_start', (event, ctx) => {
      telemetry.onAgentStart(event, ctx);
      uiController.mountFooterIfEnabled(ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('agent_end', (event, ctx) => {
      telemetry.onAgentEnd(event, ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('turn_start', (event, ctx) => {
      telemetry.onTurnStart(event, ctx);
      uiController.mountFooterIfEnabled(ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('message_update', (event, ctx) => {
      telemetry.onMessageUpdate(event, ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('turn_end', (event, ctx) => {
      telemetry.onTurnEnd(event, ctx);
      refreshTaskSurface(ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('tool_execution_start', (event, ctx) => {
      telemetry.onToolExecutionStart(event, ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('tool_execution_update', (event, ctx) => {
      telemetry.onToolExecutionUpdate(event, ctx);
      uiController.syncActivityTimer(ctx);
    });

    // Runs before pi persists the tool result: keep NUL/binary output out of session history.
    pi.on('tool_result', (event) => sanitizeToolResultEvent(event));

    pi.on('tool_execution_end', (event, ctx) => {
      telemetry.onToolExecutionEnd(event, ctx);
      uiController.syncActivityTimer(ctx);
    });

    pi.on('model_select', (_event, ctx) => {
      telemetry.syncContextMetadata(ctx);
      uiController.requestRender();
    });

    pi.on('thinking_level_select', (_event, ctx) => {
      telemetry.syncContextMetadata(ctx);
      uiController.requestRender();
    });

    pi.on('session_compact', (event, ctx) => {
      telemetry.syncContextMetadata(ctx);
      const snapshot = refreshTaskSurface(ctx);
      uiController.requestRender();
      if (!snapshot) {
        pendingPostResetReason = null;
        return;
      }
      pendingPostResetReason = `compact:${event.reason}`;
    });

    pi.on('session_tree', (_event, ctx) => {
      telemetry.syncContextMetadata(ctx);
      const snapshot = refreshTaskSurface(ctx);
      uiController.requestRender();
      if (!snapshot) {
        pendingPostResetReason = null;
        return;
      }
      pendingPostResetReason = 'tree';
    });

    // Non-destructive request-time context transform: post-reset anchor + image payload budget.
    pi.on('context', (event, ctx) => {
      const reason = pendingPostResetReason;
      pendingPostResetReason = null;
      const snapshot = reason ? refreshTaskSurface(ctx) : null;
      const anchorMsg =
        reason && snapshot
          ? {
              role: 'custom',
              customType: TASK_ANCHOR_CUSTOM_TYPE,
              content: buildTaskAnchor(snapshot, maxAnchorBytes),
              display: false,
              details: { profile: PI_EXTENSION_PROFILE_ID, reason, taskDir: snapshot.taskDir },
              timestamp: Date.now(),
            }
          : undefined;
      return applyContextImageBudget(
        event.messages,
        getEnv(),
        options.imageContextBudget,
        anchorMsg,
      );
    });
  };
}

const defaultExtension = createFarmslotPiExtension();
export default defaultExtension;
