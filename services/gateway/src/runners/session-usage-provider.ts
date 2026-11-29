import path from 'node:path';

import {
  type AgentContext,
  type AgentRole,
  nativeTurnTokens,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';
import {
  applyClaudeAssistantUsage,
  type IncrementalSessionUsageState,
  readPiAssistantUsage,
} from '@farmslot/slot-config';

export interface RecoveredUsageSession {
  contextId: string;
  runnerSessionId: string;
  runnerSessionPath: string;
}

interface UsageInterval {
  startedAt: number;
  endedAt: number;
}

export interface WorkerUsageScope {
  primaryRole: AgentRole;
  reviewerIntervals: UsageInterval[];
  contexts: Array<UsageInterval & { context: AgentContext; taskDir?: string }>;
}

/** Role windows are shared; transcript identity remains runner-owned. */
export function workerUsageScope(run: Run, runner: string): WorkerUsageScope {
  const primaryRole = primaryRoleForFlow(run.flowType);
  const contexts = run.agentContexts ?? [];
  const runEnd = Math.min(Date.now(), Date.parse(run.completedAt ?? '') || Infinity);
  return {
    primaryRole,
    reviewerIntervals: contexts
      .filter((context) => context.role === 'review' && primaryRole !== 'review')
      .map((context) => ({
        startedAt: Date.parse(context.startedAt ?? ''),
        endedAt: Date.parse(context.completedAt ?? '') || runEnd,
      }))
      .filter((interval) => Number.isFinite(interval.startedAt)),
    contexts: contexts
      .filter(
        (context) =>
          context.runner === runner && [primaryRole, 'review-fix', 'ci-fix'].includes(context.role),
      )
      .map((context) => ({
        context,
        startedAt: Date.parse(context.startedAt ?? ''),
        endedAt: Math.min(runEnd, Date.parse(context.completedAt ?? '') || Infinity),
        taskDir: context.taskFile ? path.posix.dirname(context.taskFile) : undefined,
      })),
  };
}

export const PYTHON_USAGE_TASK_PROMPT = `
def prompt_text(content):
    return content if isinstance(content, str) else '\\n'.join(block['text'] for block in content if isinstance(block, dict) and isinstance(block.get('text'), str)) if isinstance(content, list) else ''
def task_prompt_matches(text, task_dir, names=('mark',)):
    if not task_dir or task_dir in ('.', '/'):
        return False
    marker = re.escape(task_dir.rstrip('/')) + '/(?:' + '|'.join(re.escape(name) for name in names) + ')'
    return re.search(r'(?<![A-Za-z0-9_.-])' + marker + r'(?![A-Za-z0-9_./-])', text) is not None
`;

/**
 * Runner-specific transcript accounting.
 *
 * Every provider must report usage as an **increment** on the state it is given, so
 * counters started at any byte offset measure exactly the work after that offset.
 * Runners that restate session totals (codex) convert to increments here — that is the
 * runner's own semantics and belongs behind its provider, not in the budget guard.
 */
export interface RunnerSessionUsageProvider {
  readonly id: string;
  /**
   * True when the runner's records restate the session's running totals rather than
   * reporting their own usage (codex). Such a runner needs a reference reading before
   * counting can start mid-transcript, so a warm pin that cannot recover one must fail
   * closed instead of counting the next reading as if it were growth.
   *
   * This is a declaration, not a behaviour switch: the conversion to increments still
   * happens inside the provider.
   */
  readonly restatesSessionTotals: boolean;
  /** Unique worker sessions, including fix rounds, from exact role/session metadata. */
  recoverSessions?(run: Run): Promise<RecoveredUsageSession[]>;
  /** Some providers can recompute a missing session from its verified retained archive. */
  recoverArchive?(run: Run, session: RecoveredUsageSession): Promise<string | null>;
  applyRecord(
    state: IncrementalSessionUsageState,
    record: Record<string, unknown>,
  ): IncrementalSessionUsageState;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function codexUsageTotal(usage: Record<string, unknown>): number {
  const explicit = finiteNumber(usage.total_tokens);
  if (explicit !== null) return explicit;
  return (finiteNumber(usage.input_tokens) ?? 0) + (finiteNumber(usage.output_tokens) ?? 0);
}

/**
 * Fold one codex session-total reading into the running counters as an increment.
 *
 * `lastCumulative` is the previous reading. When it is absent the counters were started
 * mid-transcript (a warm-handoff pin), so this reading only establishes the reference —
 * everything it covers belongs to whoever wrote the transcript before the pin. That
 * forfeits whatever the run did before its first reading, which codex emits several
 * times per turn, so the loss is a fraction of one turn and always in the safe
 * direction: it can under-charge a run, never charge it for someone else's history.
 *
 * Only session totals may be folded. `last_token_usage` is a per-turn quantity, not a
 * session total: feeding it here would overwrite the reference with a small number and
 * charge the next record the whole difference back up to the session total. Clamping
 * alone does not save it — the reference is already poisoned by then.
 *
 * Readings are still clamped at zero so a context-compaction reset costs one reading
 * rather than going negative.
 */
function foldCodexSessionTotals(
  state: IncrementalSessionUsageState,
  usage: Record<string, unknown>,
): IncrementalSessionUsageState {
  const reading = {
    input: finiteNumber(usage.input_tokens) ?? 0,
    output: finiteNumber(usage.output_tokens) ?? 0,
    cacheRead: finiteNumber(usage.cached_input_tokens) ?? 0,
    total: codexUsageTotal(usage),
  };
  const previous = state.lastCumulative;
  const next = { ...state, lastCumulative: reading };
  if (!previous) return next;
  next.inputTokens += Math.max(0, reading.input - previous.input);
  next.outputTokens += Math.max(0, reading.output - previous.output);
  next.cacheRead += Math.max(0, reading.cacheRead - previous.cacheRead);
  next.totalTokens += Math.max(0, reading.total - previous.total);
  return next;
}

function codexApplyRecord(
  state: IncrementalSessionUsageState,
  record: Record<string, unknown>,
): IncrementalSessionUsageState {
  const payload = (record.payload as Record<string, unknown> | undefined) ?? {};

  if (
    record.type === 'response_item' &&
    payload.type === 'message' &&
    payload.role === 'assistant'
  ) {
    return { ...state, turns: state.turns + 1 };
  }
  if (record.type === 'turn.completed' && record.usage) {
    // `codex exec --json` puts this turn's usage at the top level. It is already an
    // increment, so it is added directly and must never reach foldCodexSessionTotals:
    // doing so both charges a bogus delta and re-seats the session reference to a
    // per-turn figure, which double-charges the whole session on the next reading.
    const usage = record.usage as Record<string, unknown>;
    const next = { ...state, turns: state.turns + 1 };
    next.inputTokens += finiteNumber(usage.input_tokens) ?? 0;
    next.outputTokens += finiteNumber(usage.output_tokens) ?? 0;
    next.cacheRead += finiteNumber(usage.cached_input_tokens) ?? 0;
    next.totalTokens += codexUsageTotal(usage);
    return next;
  }
  if (record.type === 'event_msg' && payload.type === 'token_count') {
    const info = (payload.info as Record<string, unknown> | undefined) ?? {};
    const total = info.total_token_usage as Record<string, unknown> | undefined;
    // A record with only `last_token_usage` carries no session total, so it says nothing
    // about where the session stands and is skipped rather than folded.
    if (total) return foldCodexSessionTotals(state, total);
  }
  return state;
}

export const claudeSessionUsageProvider = {
  id: 'claude-jsonl',
  restatesSessionTotals: false,
  async recoverSessions(run) {
    return (await import('./claude-usage-sessions.js')).recoverClaudeUsageSessions(run);
  },
  async recoverArchive(run, session) {
    return (await import('./claude-usage-sessions.js')).recoverClaudeUsageArchive(run, session);
  },
  applyRecord: applyClaudeAssistantUsage,
} satisfies RunnerSessionUsageProvider;

export const codexSessionUsageProvider: RunnerSessionUsageProvider = {
  id: 'codex-jsonl',
  restatesSessionTotals: true,
  async recoverSessions(run) {
    return (await import('./codex-usage-sessions.js')).recoverCodexUsageSessions(run);
  },
  applyRecord: codexApplyRecord,
};

export const piSessionUsageProvider = {
  id: 'pi-jsonl',
  restatesSessionTotals: false,
  async recoverSessions(run) {
    return (await import('./pi-observability.js')).recoverPiUsageSessions(run);
  },
  applyRecord(state, record) {
    const usage = readPiAssistantUsage(record);
    if (!usage) return state;
    return {
      ...state,
      turns: state.turns + 1,
      inputTokens: state.inputTokens + usage.inputTokens,
      outputTokens: state.outputTokens + usage.outputTokens,
      cacheCreation: state.cacheCreation + usage.cacheCreation,
      cacheRead: state.cacheRead + usage.cacheRead,
      totalTokens: state.totalTokens + usage.totalTokens,
    };
  },
} satisfies RunnerSessionUsageProvider;

/**
 * Antigravity's transcript is its native session journal: each `turn.completed` carries the turn's
 * own ACP usage. Thought tokens are inside output, so they are not added again.
 *
 * This incremental fold does not drop an event the host restates under the same generation and
 * sequence; receipts come from the node program, whose journal reader does. No caller folds a
 * native journal today (native transport skips budget sampling and warm pins); one that starts
 * to must carry the same dedup first.
 */
function antigravityJournalPath(
  explicitPath?: string | null,
  nativeSession?: { sessionId?: string | null; stateDirectory?: string | null } | null,
): string | null {
  if (explicitPath) return explicitPath;
  if (nativeSession?.stateDirectory && nativeSession?.sessionId) {
    return path.resolve(
      nativeSession.stateDirectory,
      '../../..',
      'sessions',
      `${nativeSession.sessionId}.journal`,
    );
  }
  return null;
}

export const antigravitySessionUsageProvider = {
  id: 'native-journal',
  restatesSessionTotals: false,
  async recoverSessions(run: Run): Promise<RecoveredUsageSession[]> {
    const sessions = new Map<string, RecoveredUsageSession>();
    const primary = primaryRoleForFlow(run.flowType);
    const add = (contextId: string, id?: string | null, file?: string | null) => {
      if (id && file) sessions.set(id, { contextId, runnerSessionId: id, runnerSessionPath: file });
    };
    add(primary, run.metrics.runnerSessionId, run.metrics.runnerSessionPath);
    for (const { context } of workerUsageScope(run, 'antigravity').contexts) {
      add(
        context.id,
        context.runnerSessionId,
        antigravityJournalPath(context.runnerSessionPath, context.nativeSession),
      );
    }
    const roles = new Set([primary, 'primary', 'worker', 'review-fix', 'ci-fix']);
    for (const row of run.sessionUsage ?? []) {
      if (
        row.runner !== 'antigravity' ||
        row.kind === 'helper' ||
        ![row.role, ...(row.roles ?? [])].some((role) => role && roles.has(role))
      )
        continue;
      if (row.runnerSessionId && !sessions.has(row.runnerSessionId))
        add(row.contextIds?.[0] ?? primary, row.runnerSessionId, row.runnerSessionPath);
    }
    return [...sessions.values()];
  },
  applyRecord(state, record) {
    const event = record.event;
    if (
      !event ||
      typeof event !== 'object' ||
      !('type' in event) ||
      event.type !== 'turn.completed'
    )
      return state;
    const usage =
      'usage' in event && event.usage && typeof event.usage === 'object' ? event.usage : {};
    const tokens = 'tokens' in usage ? nativeTurnTokens(usage.tokens) : undefined;
    return {
      ...state,
      turns: state.turns + 1,
      ...(tokens
        ? {
            inputTokens: state.inputTokens + tokens.inputTokens,
            outputTokens: state.outputTokens + tokens.outputTokens,
            cacheCreation: state.cacheCreation + (tokens.cachedWriteTokens ?? 0),
            cacheRead: state.cacheRead + (tokens.cachedReadTokens ?? 0),
            totalTokens: state.totalTokens + tokens.totalTokens,
          }
        : {}),
    };
  },
} satisfies RunnerSessionUsageProvider;

/** One pure accounting catalog for runner controls and offline maintenance. */
export const runnerSessionUsageProviders: ReadonlyMap<string, RunnerSessionUsageProvider> = new Map<
  string,
  RunnerSessionUsageProvider
>([
  ['claude', claudeSessionUsageProvider],
  ['codex', codexSessionUsageProvider],
  ['pi', piSessionUsageProvider],
  ['antigravity', antigravitySessionUsageProvider],
]);
