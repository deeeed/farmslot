import {
  DEFAULT_EXPLORE_MAX_TURNS,
  executeExploreQuery,
  type ExploreSpawnFn,
  MAX_EXPLORE_TURNS,
} from './explore.js';
import {
  ALLOWED_MARK_SUBCOMMANDS,
  type MarkCommandInput,
  normalizeMarkToolArgs,
  runMarkCommand,
} from './mark.js';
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
  inspectTaskWorkspace,
  MAX_TASK_ANCHOR_BYTES,
  type TaskWorkspaceSnapshot,
} from './task-workspace.js';

export const TASK_ANCHOR_SECTION_KEY = 'farmslot_task_anchor' as const;
export const TASK_ANCHOR_CUSTOM_TYPE = 'farmslot-task-anchor' as const;

export interface CreateFarmslotPiExtensionOptions {
  env?: EnvRecord;
  maxAnchorBytes?: number;
  agentBinary?: string;
  piBinary?: string;
  guardExtensionPath?: string;
  spawnExploreProcess?: ExploreSpawnFn;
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

function updateUiStatus(ctx: PiExtensionContext, snapshot: TaskWorkspaceSnapshot | null): void {
  if (!ctx.hasUI || !ctx.ui?.setStatus) return;
  ctx.ui.setStatus('farmslot', snapshot ? formatStatusBadge(snapshot) : undefined);
}

function isFlagEnabled(pi: PiExtensionAPI): boolean {
  return pi.getFlag?.(SUBAGENT_FLAG_NAME) === true;
}

/**
 * Only inject task-workspace files into the system prompt / context when the
 * task directory was explicitly provided by operator env (`FARMSLOT_TASK_DIR` /
 * `FARMSLOT_TASK_FILE`) OR Pi explicitly trusts the checkout (`ctx.isProjectTrusted()`).
 */
function inspectTrustedTaskWorkspace(
  ctx: PiExtensionContext,
  env: EnvRecord,
): TaskWorkspaceSnapshot | null {
  const snapshot = inspectTaskWorkspace(ctx.cwd, env);
  if (!snapshot) return null;
  if (snapshot.taskDirSource === 'env-task-dir' || snapshot.taskDirSource === 'env-task-file') {
    return snapshot;
  }
  return ctx.isProjectTrusted?.() === true ? snapshot : null;
}

export function createFarmslotPiExtension(
  options: CreateFarmslotPiExtensionOptions = {},
): (pi: PiExtensionAPI) => void {
  return function farmslotPiExtension(pi: PiExtensionAPI): void {
    const getEnv = (): EnvRecord => options.env ?? process.env;
    const maxAnchorBytes = options.maxAnchorBytes ?? MAX_TASK_ANCHOR_BYTES;
    let exploreToolRegistered = false;
    let pendingPostResetReason: string | null = null;

    pi.registerFlag?.(SUBAGENT_FLAG_NAME, {
      type: 'boolean',
      default: false,
      description:
        'Opt in to the bounded read-only farmslot_explore subagent (equivalent to FARMSLOT_PI_SUBAGENT=1).',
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
        const snapshot = inspectTaskWorkspace(ctx.cwd, env);
        const profile = resolvePiExtensionProfile(env, isFlagEnabled(pi));
        if (!snapshot) {
          return textToolResult(
            'No Farmslot task workspace detected (no FARMSLOT_TASK_DIR and no .task/ directory with task files).',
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
        'Validated, shell-injection-safe wrapper for Farmslot ./mark (or farmslot-agent mark fallback). ' +
        'Use subcommand="step" with step=N for checklist progress, "blocked"/"no-change" with reason, or "complete"/"done" at task closeout.',
      promptSnippet:
        'Update Farmslot task checklist/signal safely via ./mark without shell interpolation.',
      promptGuidelines: [
        'Prefer farmslot_mark over raw shell ./mark commands and never hand-edit SIGNAL.json.',
      ],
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
            projectTrusted: ctx.isProjectTrusted?.() === true,
            signal: signal ?? ctx.signal,
            agentBinary: options.agentBinary,
          });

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
        const snapshot = inspectTaskWorkspace(ctx.cwd, env);
        const message = snapshot
          ? `${profile.variant} (${profile.version})\n${buildTaskAnchor(snapshot, maxAnchorBytes)}`
          : `${profile.variant} (${profile.version}) — no active Farmslot task workspace`;
        ctx.ui?.notify?.(message, 'info');
      },
    });

    pi.on('session_start', (_event, ctx) => {
      registerExploreToolIfAllowed(isFlagEnabled(pi));
      pendingPostResetReason = null;
      const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv());
      updateUiStatus(ctx, snapshot);
    });

    pi.on('before_agent_start', (event: PiBeforeAgentStartEvent, ctx) => {
      const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv());
      updateUiStatus(ctx, snapshot);
      if (!snapshot) {
        delete event.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY];
        return;
      }
      event.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY] = buildTaskAnchor(
        snapshot,
        maxAnchorBytes,
      );
    });

    pi.on('session_compact', (event, ctx) => {
      const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv());
      updateUiStatus(ctx, snapshot);
      if (!snapshot) {
        pendingPostResetReason = null;
        return;
      }
      pendingPostResetReason = `compact:${event.reason}`;
    });

    pi.on('session_tree', (_event, ctx) => {
      const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv());
      updateUiStatus(ctx, snapshot);
      if (!snapshot) {
        pendingPostResetReason = null;
        return;
      }
      pendingPostResetReason = 'tree';
    });

    // Inject the refreshed task anchor immediately before the next LLM request
    // following compaction or tree navigation (including mid-run auto-compaction).
    pi.on('context', (event, ctx) => {
      if (!pendingPostResetReason) return undefined;
      const reason = pendingPostResetReason;
      pendingPostResetReason = null;

      const snapshot = inspectTrustedTaskWorkspace(ctx, getEnv());
      updateUiStatus(ctx, snapshot);
      if (!snapshot) return undefined;

      const anchor = buildTaskAnchor(snapshot, maxAnchorBytes);
      return {
        messages: [
          ...event.messages,
          {
            role: 'custom',
            customType: TASK_ANCHOR_CUSTOM_TYPE,
            content: anchor,
            display: false,
            details: {
              profile: PI_EXTENSION_PROFILE_ID,
              reason,
              taskDir: snapshot.taskDir,
            },
            timestamp: Date.now(),
          },
        ],
      };
    });
  };
}

const defaultExtension = createFarmslotPiExtension();
export default defaultExtension;
