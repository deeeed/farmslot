import type { NativeSessionInfo } from '../rpc/native-session.js';

import { truncateUtf8Text } from './session-origin.js';

/** Health tone shared by the context meter, the growth banner, and gateway hygiene. */
export type NativeSessionHealthTone = 'ok' | 'warn' | 'critical';

export type NativeSessionHealthSignalKind = 'context' | 'journal' | 'cost' | 'age';

/** Thresholds for one long-running session; each pair is `warn` then `critical`. */
export interface NativeSessionHealthPolicy {
  contextWarnPercent: number;
  contextCriticalPercent: number;
  journalWarnBytes: number;
  journalCriticalBytes: number;
  costWarnUsd: number;
  costCriticalUsd: number;
  ageWarnHours: number;
  ageCriticalHours: number;
}

const MIB = 1024 * 1024;

export const DEFAULT_NATIVE_SESSION_HEALTH_POLICY: Readonly<NativeSessionHealthPolicy> = {
  contextWarnPercent: 70,
  contextCriticalPercent: 85,
  journalWarnBytes: 50 * MIB,
  journalCriticalBytes: 150 * MIB,
  costWarnUsd: 50,
  costCriticalUsd: 200,
  ageWarnHours: 24,
  ageCriticalHours: 72,
};

/** Bound of the handover brief, so it fits a fresh session's first prompt. */
export const NATIVE_SESSION_HANDOVER_MAX_BYTES = 4096;

export interface NativeSessionHealthSignal {
  kind: NativeSessionHealthSignalKind;
  tone: Exclude<NativeSessionHealthTone, 'ok'>;
  value: number;
  threshold: number;
  label: string;
}

export interface NativeSessionHealthEvaluation {
  tone: NativeSessionHealthTone;
  /** Breached signals, most severe first. */
  signals: NativeSessionHealthSignal[];
}

export interface NativeSessionHealthInput {
  fillPercent?: number;
  journalBytes?: number;
  costUsd?: number | null;
  /** ISO time the session started, for age. */
  startedAt?: string;
  now: number;
}

const POLICY_KEYS = Object.keys(DEFAULT_NATIVE_SESSION_HEALTH_POLICY) as Array<
  keyof NativeSessionHealthPolicy
>;

/**
 * Merge overrides onto the defaults. A pair whose `warn` is not below its `critical`, or any
 * non-positive or non-finite value, is a configuration error, not a silent fallback.
 */
export function resolveNativeSessionHealthPolicy(
  overrides: Partial<NativeSessionHealthPolicy> = {},
): NativeSessionHealthPolicy {
  const policy = { ...DEFAULT_NATIVE_SESSION_HEALTH_POLICY, ...overrides };
  for (const key of POLICY_KEYS) {
    const value = policy[key];
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`Session health ${key} must be a positive number`);
  }
  const pairs: Array<[keyof NativeSessionHealthPolicy, keyof NativeSessionHealthPolicy]> = [
    ['contextWarnPercent', 'contextCriticalPercent'],
    ['journalWarnBytes', 'journalCriticalBytes'],
    ['costWarnUsd', 'costCriticalUsd'],
    ['ageWarnHours', 'ageCriticalHours'],
  ];
  for (const [warn, critical] of pairs)
    if (policy[warn] >= policy[critical])
      throw new Error(`Session health ${warn} must be below ${critical}`);
  if (policy.contextCriticalPercent > 100)
    throw new Error('Session health contextCriticalPercent must be at most 100');
  return policy;
}

export function formatSessionBytes(bytes: number): string {
  if (bytes >= 1024 * MIB) return `${(bytes / (1024 * MIB)).toFixed(1)} GB`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
}

function formatUsd(value: number): string {
  return `$${value >= 100 ? Math.round(value) : value.toFixed(2)}`;
}

function signal(
  kind: NativeSessionHealthSignalKind,
  value: number | undefined,
  warn: number,
  critical: number,
  label: (value: number) => string,
): NativeSessionHealthSignal | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  if (value >= critical)
    return { kind, tone: 'critical', value, threshold: critical, label: label(value) };
  if (value >= warn) return { kind, tone: 'warn', value, threshold: warn, label: label(value) };
  return undefined;
}

/** Evaluate every growth signal against the policy. Absent readings never breach. */
export function evaluateNativeSessionHealth(
  input: NativeSessionHealthInput,
  policy: NativeSessionHealthPolicy = DEFAULT_NATIVE_SESSION_HEALTH_POLICY,
): NativeSessionHealthEvaluation {
  const started = input.startedAt ? Date.parse(input.startedAt) : Number.NaN;
  const ageHours = Number.isFinite(started)
    ? Math.max(0, (input.now - started) / 3_600_000)
    : undefined;
  const signals = [
    signal(
      'context',
      input.fillPercent,
      policy.contextWarnPercent,
      policy.contextCriticalPercent,
      (value) => `context ${Math.round(value)}% full`,
    ),
    signal(
      'journal',
      input.journalBytes,
      policy.journalWarnBytes,
      policy.journalCriticalBytes,
      (value) => `journal ${formatSessionBytes(value)}`,
    ),
    signal(
      'cost',
      input.costUsd ?? undefined,
      policy.costWarnUsd,
      policy.costCriticalUsd,
      (value) => `${formatUsd(value)} spent`,
    ),
    signal(
      'age',
      ageHours,
      policy.ageWarnHours,
      policy.ageCriticalHours,
      (value) => `${Math.floor(value)}h old`,
    ),
  ].filter((entry): entry is NativeSessionHealthSignal => entry !== undefined);
  signals.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'critical' ? -1 : 1));
  const tone = signals[0]?.tone ?? 'ok';
  return { tone, signals };
}

type HealthSession = Pick<
  NativeSessionInfo,
  'journalBytes' | 'liveUsage' | 'startedAt' | 'capabilities'
>;

/** Evaluate a session summary, taking context fill from the client meter when it has one. */
export function evaluateNativeSessionInfoHealth(
  session: HealthSession,
  fillPercent: number | undefined,
  now: number,
  policy?: NativeSessionHealthPolicy,
): NativeSessionHealthEvaluation {
  return evaluateNativeSessionHealth(
    {
      fillPercent,
      journalBytes: session.journalBytes,
      costUsd: session.liveUsage?.costUsd,
      startedAt: session.startedAt,
      now,
    },
    policy,
  );
}

export type NativeSessionHealthAction = 'none' | 'compact' | 'handover';

/**
 * Compaction shrinks the context window only: a grown journal, spend or age needs a fresh session.
 * Compact when context is the most severe reason and the runner compacts natively.
 */
export function nativeSessionHealthAction(
  evaluation: NativeSessionHealthEvaluation,
  session: Pick<NativeSessionInfo, 'capabilities'>,
): NativeSessionHealthAction {
  if (evaluation.tone === 'ok') return 'none';
  const worst = evaluation.signals.filter((entry) => entry.tone === evaluation.tone);
  const contextOnly = worst.every((entry) => entry.kind === 'context');
  return contextOnly && session.capabilities.contextCompaction === true ? 'compact' : 'handover';
}

/** Why the banner shows: OOM risk from journal growth and the higher per-turn cost of a long history. */
export function describeNativeSessionHealth(evaluation: NativeSessionHealthEvaluation): string {
  if (evaluation.tone === 'ok') return '';
  const reasons = evaluation.signals.map((entry) => entry.label).join(' · ');
  const risk =
    evaluation.tone === 'critical'
      ? 'It risks a host out-of-memory crash, and every turn re-sends a very long history.'
      : 'Each turn re-sends more history, so it costs more, and the host holds more memory.';
  return `${reasons}. ${risk}`;
}

/** Banner visibility: `warn` hides for the turn it was dismissed in; `critical` never hides. */
export function isNativeSessionHealthBannerVisible(
  tone: NativeSessionHealthTone,
  dismissedTurnKey: string | undefined,
  currentTurnKey: string,
): boolean {
  if (tone === 'ok') return false;
  if (tone === 'critical') return true;
  return dismissedTurnKey !== currentTurnKey;
}

/** One key per session turn: a dismissal lapses when the next turn completes. */
export function nativeSessionHealthTurnKey(
  session: Pick<NativeSessionInfo, 'id' | 'turnCount'>,
): string {
  return `${session.id}:${session.turnCount ?? 0}`;
}

type HandoverSession = Pick<
  NativeSessionInfo,
  | 'id'
  | 'name'
  | 'cwd'
  | 'runner'
  | 'model'
  | 'observedModel'
  | 'executionNodeId'
  | 'turnCount'
  | 'openingPromptSnippet'
>;

/** A bounded, structured brief that opens the replacement session. */
export function buildNativeSessionHandoverBrief(
  session: HandoverSession,
  evaluation: NativeSessionHealthEvaluation,
): string {
  const model = session.observedModel ?? session.model;
  const lines = [
    '# Session handover',
    '',
    `Continue the work of native session \`${session.id}\`${session.name ? ` ("${session.name}")` : ''}.`,
    'It was rotated because it grew too large:',
    ...evaluation.signals.map((entry) => `- ${entry.label} (${entry.tone})`),
    '',
    '## Previous session',
    `- Workspace: \`${session.cwd}\` on \`${session.executionNodeId}\``,
    `- Runner: ${session.runner}${model ? ` · ${model}` : ''}`,
    ...(session.turnCount !== undefined ? [`- Turns: ${session.turnCount}`] : []),
    ...(session.openingPromptSnippet
      ? [
          '- Original task:',
          `  > ${truncateUtf8Text(session.openingPromptSnippet.replace(/\s+/g, ' ').trim(), 1024).text}`,
        ]
      : []),
    '',
    '## First steps',
    `1. Read the recent history: \`farmslot chat read ${session.id}\`.`,
    '2. Summarize open threads, pending decisions and follow-ups before acting.',
    '3. Keep this session lean: hand over again before it grows this large.',
  ];
  return truncateUtf8Text(lines.join('\n'), NATIVE_SESSION_HANDOVER_MAX_BYTES).text;
}
