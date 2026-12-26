import { formatBytes } from '../format.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';
import { utf8ByteLength } from '../utf8-byte-length.js';

import { truncateUtf8Text } from './session-origin.js';

/** Health tone shared by the context meter, the growth banner, and gateway hygiene. */
export type NativeSessionHealthTone = 'ok' | 'warn' | 'critical';

export type NativeSessionHealthSignalKind = 'context' | 'journal' | 'cost' | 'age';

/** Thresholds for one long-running session; each pair is `warn` then `critical`. */
export interface NativeSessionHealthPolicy {
  contextWarnPercent: number;
  contextCriticalPercent: number;
  /**
   * Disk use and host startup time only: the host holds a bounded window of any journal in memory.
   * Unlike the other lines, a journal warns only above this size, not at it.
   */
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
  journalWarnBytes: 512 * MIB,
  journalCriticalBytes: 2048 * MIB,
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

/** Every threshold key, for parsing overrides from configuration. */
export const NATIVE_SESSION_HEALTH_POLICY_KEYS = Object.keys(
  DEFAULT_NATIVE_SESSION_HEALTH_POLICY,
) as ReadonlyArray<keyof NativeSessionHealthPolicy>;

/**
 * Merge overrides onto the defaults. A pair whose `warn` is not below its `critical`, or any
 * non-positive or non-finite value, is a configuration error, not a silent fallback.
 */
export function resolveNativeSessionHealthPolicy(
  overrides: Partial<NativeSessionHealthPolicy> = {},
): NativeSessionHealthPolicy {
  const policy = { ...DEFAULT_NATIVE_SESSION_HEALTH_POLICY, ...overrides };
  // A critical-only override could previously rely on the 50 MiB warning line.
  if (
    overrides.journalWarnBytes === undefined &&
    policy.journalCriticalBytes <= policy.journalWarnBytes
  )
    policy.journalWarnBytes = 50 * MIB;
  for (const key of NATIVE_SESSION_HEALTH_POLICY_KEYS) {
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

/** Spend label shared by the pill, signal labels and the explanation sheet. */
export function formatNativeSessionHealthUsd(value: number): string {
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
  if (kind === 'journal' && value === warn) return undefined;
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
      (value) => `journal ${formatBytes(value, { compactPrecision: true })}`,
    ),
    signal(
      'cost',
      input.costUsd ?? undefined,
      policy.costWarnUsd,
      policy.costCriticalUsd,
      (value) => `${formatNativeSessionHealthUsd(value)} spent`,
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
 * Compact whenever context is among the most severe reasons and the runner compacts natively: a
 * grown journal, spend or age beside it is no reason to leave the context full. Compaction shrinks
 * the context window only, so without a context breach those need a fresh session.
 */
export function nativeSessionHealthAction(
  evaluation: NativeSessionHealthEvaluation,
  session: Pick<NativeSessionInfo, 'capabilities'>,
): NativeSessionHealthAction {
  if (evaluation.tone === 'ok') return 'none';
  const contextIsWorst = evaluation.signals.some(
    (entry) => entry.kind === 'context' && entry.tone === evaluation.tone,
  );
  return contextIsWorst && session.capabilities.contextCompaction === true ? 'compact' : 'handover';
}

function formatCompactSignalLabel(entry: NativeSessionHealthSignal): string {
  switch (entry.kind) {
    case 'context':
      return `${Math.round(entry.value)}% ctx`;
    case 'journal':
      return formatBytes(entry.value, { compactPrecision: true });
    case 'cost':
      return formatNativeSessionHealthUsd(entry.value);
    case 'age':
      return `${Math.floor(entry.value)}h`;
  }
}

/** Compact pill label from the highest-severity signal (e.g. `760 MB`, `92% ctx`, `$12.40`, `72h`). */
export function formatNativeSessionHealthPillLabel(
  evaluation: NativeSessionHealthEvaluation,
): string {
  const primary = evaluation.signals[0];
  return primary ? formatCompactSignalLabel(primary) : '';
}

/** Secondary single-line detail for the expanded strip (extra signals plus concise severity). */
export function formatNativeSessionHealthStripDetail(
  evaluation: NativeSessionHealthEvaluation,
): string {
  if (evaluation.tone === 'ok' || evaluation.signals.length === 0) return '';
  const extras = evaluation.signals.slice(1).map(formatCompactSignalLabel);
  const status =
    evaluation.signals[0]?.kind === 'journal'
      ? 'Large session log'
      : evaluation.tone === 'critical'
        ? 'Session too large'
        : 'Session growing';
  return [...extras, status].join(' · ');
}

/**
 * The evaluation as the banner and gateway hygiene act on it: only context and the journal set the
 * tone, and they lead. Age and spend stay listed as detail, but alone they leave the tone `ok`.
 */
export function actionableNativeSessionHealth(
  evaluation: NativeSessionHealthEvaluation,
): NativeSessionHealthEvaluation {
  const passive = (entry: NativeSessionHealthSignal) =>
    entry.kind === 'age' || entry.kind === 'cost';
  const growth = evaluation.signals.filter((entry) => !passive(entry));
  return {
    tone: growth[0]?.tone ?? 'ok',
    signals: [...growth, ...evaluation.signals.filter(passive)],
  };
}

/**
 * True when nothing breached needs action, on any runner: context is within its limits and the
 * journal is below critical. What is left, a `warn` journal or any age or spend, is information.
 */
export function isQuietNativeSessionHealthWarning(
  evaluation: NativeSessionHealthEvaluation,
): boolean {
  return (
    evaluation.signals.length > 0 &&
    !evaluation.signals.some(
      (entry) =>
        entry.kind === 'context' || (entry.kind === 'journal' && entry.tone === 'critical'),
    )
  );
}

/** Prompt context is healthy on a compacting session: growth is in the log, age or spend only. */
export function nativeSessionHealthContextIsLean(
  evaluation: NativeSessionHealthEvaluation,
  session: Pick<NativeSessionInfo, 'capabilities'>,
): boolean {
  return (
    session.capabilities.contextCompaction === true &&
    !evaluation.signals.some((entry) => entry.kind === 'context')
  );
}

/** What a growing session log costs, for every surface that explains it. */
export const NATIVE_SESSION_LOG_COST =
  'The session log uses disk space and adds to host startup time; it does not fill host memory.';

/** Why the banner shows: only a breaching context signal claims each turn re-sends more history. */
export function describeNativeSessionHealth(
  evaluation: NativeSessionHealthEvaluation,
  session: Pick<NativeSessionInfo, 'capabilities'>,
): string {
  if (evaluation.tone === 'ok') return '';
  const reasons = evaluation.signals.map((entry) => entry.label).join(' · ');
  const critical = evaluation.tone === 'critical';
  // Only a full context makes each turn re-send a long history; a journal, spend and age do not.
  const growth = evaluation.signals.some((entry) => entry.kind === 'context')
    ? critical
      ? 'Every turn re-sends a very long history.'
      : 'Each turn re-sends more history, so it costs more.'
    : nativeSessionHealthContextIsLean(evaluation, session)
      ? `Compaction keeps prompt context lean. ${NATIVE_SESSION_LOG_COST}`
      : NATIVE_SESSION_LOG_COST;
  return `${reasons}. ${growth}`;
}

export type NativeSessionHealthBannerState = 'hidden' | 'expanded' | 'collapsed';

/** A snooze for one session: lasts the whole session, not one turn. */
export interface NativeSessionHealthDismissal {
  sessionId: string;
  tone: Exclude<NativeSessionHealthTone, 'ok'>;
}

/** Snooze the banner for the session at its current tone, collapsing it into a pill. */
export function dismissNativeSessionHealthBanner(
  tone: NativeSessionHealthTone,
  sessionId: string,
): NativeSessionHealthDismissal | undefined {
  return tone === 'ok' ? undefined : { sessionId, tone };
}

/**
 * Whether a snooze still covers the session: a `warn` snooze lasts until the session turns
 * `critical`; a `critical` snooze lasts for the rest of the session.
 */
export function isNativeSessionHealthSnoozed(
  tone: NativeSessionHealthTone,
  sessionId: string,
  dismissal: NativeSessionHealthDismissal | undefined,
): boolean {
  if (tone === 'ok' || dismissal?.sessionId !== sessionId) return false;
  return dismissal.tone === 'critical' || tone === 'warn';
}

/**
 * Banner visibility and collapse state:
 * - `ok`, and any age or spend without a context or journal breach, is hidden.
 * - A `warn` journal with healthy context is a collapsed pill.
 * - A context breach or a `critical` journal starts expanded.
 * - A snooze collapses the banner for the rest of the session; a `warn` snooze re-expands when
 *   the session escalates to `critical`. The pill keeps the risk visible and tappable.
 */
export function resolveNativeSessionHealthBannerState(
  evaluation: NativeSessionHealthEvaluation,
  session: Pick<NativeSessionInfo, 'id'>,
  dismissal: NativeSessionHealthDismissal | undefined,
): NativeSessionHealthBannerState {
  const { tone } = actionableNativeSessionHealth(evaluation);
  if (tone === 'ok') return 'hidden';
  if (isNativeSessionHealthSnoozed(tone, session.id, dismissal)) return 'collapsed';
  return isQuietNativeSessionHealthWarning(evaluation) ? 'collapsed' : 'expanded';
}

/** One key per session turn, for the gateway's per-turn hygiene notices. */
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
  | 'nativeSessionPath'
>;

export interface NativeSessionHandoverLane {
  id: string;
  executionNodeId: string;
  label: string;
  state: NativeSessionInfo['state'];
}

const HANDOVER_LANES_MAX = 12;

/** One message of the conversation, as the handover brief quotes it. */
export interface NativeSessionHandoverMessage {
  role: 'user' | 'assistant';
  text: string;
}

const HANDOVER_MESSAGES_MAX = 6;
const HANDOVER_MESSAGE_MAX_BYTES = 600;

/** The last few messages people and the assistant wrote, oldest first. */
export function recentHandoverMessages(
  entries: readonly { kind: string; text: string }[],
): NativeSessionHandoverMessage[] {
  const recent: NativeSessionHandoverMessage[] = [];
  for (let i = entries.length - 1; i >= 0 && recent.length < HANDOVER_MESSAGES_MAX; i -= 1) {
    const { kind, text } = entries[i]!;
    if ((kind === 'user' || kind === 'assistant') && text.trim())
      recent.unshift({ role: kind, text });
  }
  return recent;
}

/** Quotes the newest messages that fit `maxBytes`, so an older one is what goes missing. */
function handoverMessageLines(
  messages: readonly NativeSessionHandoverMessage[],
  maxBytes: number,
): string[] {
  const heading = ['', '## Recent messages, oldest first'];
  const quoted: string[] = [];
  let left = maxBytes - utf8ByteLength(`${heading.join('\n')}\n`);
  for (const { role, text } of [...messages].reverse()) {
    const cut = truncateUtf8Text(text.replace(/\s+/g, ' ').trim(), HANDOVER_MESSAGE_MAX_BYTES);
    const line = `- ${role === 'user' ? 'User' : 'Assistant'}: ${cut.text}${cut.truncated ? '…' : ''}`;
    left -= utf8ByteLength(`${line}\n`);
    if (left < 0) break;
    quoted.unshift(line);
  }
  return quoted.length ? [...heading, ...quoted] : [];
}

function handoverLaneLines(lanes: readonly NativeSessionHandoverLane[]): string[] {
  if (!lanes.length) return [];
  const more = lanes.length - HANDOVER_LANES_MAX;
  return [
    '',
    '## Open child lanes',
    ...lanes
      .slice(0, HANDOVER_LANES_MAX)
      .map(
        (lane) =>
          `- ${truncateUtf8Text(lane.label, 80).text}: \`${lane.id}\` on \`${lane.executionNodeId}\` (${lane.state})`,
      ),
    ...(more > 0 ? [`- and ${more} more: \`farmslot chat list\``] : []),
  ];
}

/**
 * A bounded, structured brief that opens the replacement session. `rollover` is for a session that
 * closes once the brief is delivered, and names the child lanes it leaves behind.
 */
export function buildNativeSessionHandoverBrief(
  session: HandoverSession,
  evaluation: NativeSessionHealthEvaluation,
  rollover?: {
    lanes: readonly NativeSessionHandoverLane[];
    messages?: readonly NativeSessionHandoverMessage[];
  },
): string {
  const model = session.observedModel ?? session.model;
  const lanes = rollover?.lanes ?? [];
  const before = [
    '# Session handover',
    '',
    `Continue the work of native session \`${session.id}\`${session.name ? ` ("${session.name}")` : ''}.`,
    ...(evaluation.signals.length || !rollover
      ? ['It is being handed over because it grew too large:']
      : []),
    ...evaluation.signals.map((entry) => `- ${entry.label} (${entry.tone})`),
    ...(rollover ? ['It closes after this message; its history stays readable.'] : []),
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
    ...(rollover && session.nativeSessionPath
      ? [`- Transcript: \`${session.nativeSessionPath}\``]
      : []),
    ...handoverLaneLines(lanes),
  ];
  const after = [
    '',
    '## First steps',
    `1. Read the recent history: \`farmslot chat read ${session.id}\`.`,
    '2. Summarize open threads, pending decisions and follow-ups before acting.',
    ...(lanes.length
      ? ['3. Tell each open child lane to report to this session; they still know the old ID.']
      : []),
    `${lanes.length ? 4 : 3}. Keep this session lean: hand over again before it grows this large.`,
  ];
  const spare =
    NATIVE_SESSION_HANDOVER_MAX_BYTES - utf8ByteLength([...before, ...after].join('\n'));
  const lines = [...before, ...handoverMessageLines(rollover?.messages ?? [], spare), ...after];
  return truncateUtf8Text(lines.join('\n'), NATIVE_SESSION_HANDOVER_MAX_BYTES).text;
}
