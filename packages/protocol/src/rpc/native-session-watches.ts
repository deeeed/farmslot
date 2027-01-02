// Gateway-owned, non-blocking session watches: a session asks the gateway to wake it later
// (run settles, PR settles, timer, bounded interval) instead of blocking its turn on a poll loop.
import type { RunStatus } from '../contracts/runs/status.js';

import { isNativeSessionId, parseGitHubPrWorkLinkFromUrl } from './native-session-links.js';
import { NATIVE_QUOTA_RETRY_MS, type NativeSessionQuotaStop } from './native-session-quota.js';

export type NativeSessionWatchKind = 'run' | 'pr' | 'timer' | 'interval' | 'quota';
/**
 * `archived`: the run was archived or left the live store. `needs-decision` also matches an active
 * run in any status while a decision waits for a person (never its retrospective).
 */
export type NativeSessionRunWatchState = RunStatus | 'archived';
/**
 * `ci-settled` and `merged` alone make a one-shot watch. With `feedback` (review comments),
 * `changes-requested` or `conflict` the watch stays active until the PR merges or closes and wakes
 * once per new revision of each signal, read from PR monitoring.
 */
export const NATIVE_PR_WATCH_TRIGGERS = [
  'ci-settled',
  'merged',
  'feedback',
  'changes-requested',
  'conflict',
] as const;
export type NativeSessionPrWatchTrigger = (typeof NATIVE_PR_WATCH_TRIGGERS)[number];
export type NativeSessionWatchState = 'active' | 'fired' | 'cancelled' | 'expired';

/** Gateway-created: resumes a chat whose last turn failed on a spent account. */
export interface NativeSessionQuotaWatchSpec {
  kind: 'quota';
  /** Opaque account reference; never an email. */
  accountRef: string;
  /** The spent quota pool, for an account that meters model groups apart. */
  group?: string;
  /** The wake goes out only while this is still the chat's newest command. */
  failedCommandId: string;
  /** Latest reset among the account's spent windows. */
  resetsAt: string;
  /** Retries used since the last completed turn, 0 to 3. A provider reset does not refill them. */
  attempt: number;
}

export type NativeSessionWatchSpec =
  | { kind: 'run'; runId: string; states: NativeSessionRunWatchState[] }
  | { kind: 'pr'; repo: string; number: number; on: NativeSessionPrWatchTrigger[] }
  | { kind: 'timer'; fireAt: string }
  | { kind: 'interval'; intervalMs: number; maxTicks: number }
  | NativeSessionQuotaWatchSpec;

export interface NativeSessionWatch {
  id: string;
  sessionId: string;
  executionNodeId: string;
  spec: NativeSessionWatchSpec;
  label?: string;
  /** Appended to the wake message the session receives. */
  prompt?: string;
  idempotencyKey?: string;
  state: NativeSessionWatchState;
  createdAt: string;
  updatedAt: string;
  /** Next timer or interval tick; absent for event-driven watches. */
  nextFireAt?: string;
  /** Wakes delivered so far (interval ticks, or 1 once a one-shot fired). */
  ticks: number;
  lastFiredAt?: string;
  /** Short reason for the last wake or for ending (`run reached done`, `session closed`). */
  lastReason?: string;
  /** PR watches: wakes in a row that carried only review comments. */
  commentOnlyWakes?: number;
  /** Set while comment wakes are paused at `maxCommentOnlyWakes`; other PR signals still wake. */
  feedbackPausedAt?: string;
}

export interface NativeSessionWatchListParams {
  sessionId: string;
  executionNodeId?: string;
  /** Also return recently fired, cancelled and expired watches. */
  includeInactive?: boolean;
  /** Also read whether the chat is stopped on a spent account. Asks the provider once. */
  includeQuota?: boolean;
  /** Also return the active watches of every session below this one. */
  includeChildren?: boolean;
}
export interface NativeSessionWatchListResult {
  watches: NativeSessionWatch[];
  /** With `includeQuota`: set while the last turn failed on a spent account. */
  quotaStop?: NativeSessionQuotaStop;
  /** With `includeChildren`, each naming its session. Absent on older gateways. */
  childWatches?: NativeSessionWatch[];
}

export type NativeSessionWatchSpecInput =
  | { kind: 'run'; runId: string; states?: NativeSessionRunWatchState[] }
  | { kind: 'pr'; pr: string; on?: NativeSessionPrWatchTrigger[] }
  | { kind: 'timer'; afterMs?: number; fireAt?: string }
  | { kind: 'interval'; intervalMs: number; maxTicks: number }
  /** The gateway reads the account and reset itself; the caller only names the failure it saw. */
  | { kind: 'quota'; failedCommandId: string };

export interface NativeSessionWatchCreateParams {
  sessionId: string;
  executionNodeId?: string;
  watch: NativeSessionWatchSpecInput;
  label?: string;
  prompt?: string;
  /** A repeated create with the same key returns the existing watch. */
  idempotencyKey?: string;
}
export interface NativeSessionWatchCreateResult {
  watch: NativeSessionWatch;
  /** False when an identical active watch or the same idempotency key already existed. */
  created: boolean;
}

export interface NativeSessionWatchCancelParams {
  watchId: string;
}
export interface NativeSessionWatchCancelResult {
  watch: NativeSessionWatch;
}

/** Push event payload; clients re-read with `native.session.watch.list`. */
export interface NativeSessionWatchesChangedPayload {
  sessionId: string;
  executionNodeId: string;
}
export const NATIVE_SESSION_WATCHES_CHANGED = 'native.session.watches.changed';

export const NATIVE_SESSION_WATCH_LIMITS = {
  maxActivePerSession: 16,
  minAfterMs: 1_000,
  maxAfterMs: 7 * 24 * 60 * 60_000,
  minIntervalMs: 30_000,
  maxIntervalMs: 24 * 60 * 60_000,
  maxTicks: 96,
  labelMaxChars: 80,
  promptMaxChars: 2_000,
  idempotencyKeyMaxChars: 128,
  prPollMs: 60_000,
  maxCommentOnlyWakes: 10,
} as const;

/** A run that ended, or that cannot go on without a person. */
export const NATIVE_RUN_WATCH_DEFAULT_STATES: readonly NativeSessionRunWatchState[] = [
  'done',
  'failed',
  'cancelled',
  'archived',
  'needs-decision',
];
const RUN_WATCH_STATES = new Set<string>([
  ...['created', 'grading', 'writing-task', 'slot-finding', 'preparing', 'dispatching'],
  ...['monitoring', 'reviewing', 'fixing', 'review-failed', 'reconciling', 'completing'],
  ...['human-gating', 'ci-watching', 'paused', 'blocked'],
  ...NATIVE_RUN_WATCH_DEFAULT_STATES,
]);
const PR_TRIGGERS = new Set<string>(NATIVE_PR_WATCH_TRIGGERS);
const PR_SHORTHAND_RE = /^([A-Za-z0-9][\w.-]*)\/([\w.-]+?)#([1-9]\d{0,8})$/u;
const RUN_ID_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/u;
const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/u;
const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
DURATION_UNITS.d = 24 * 3_600_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** `90s`, `5m`, `2h`, `1d`, `250ms`; a bare number is seconds. */
export function parseNativeWatchDuration(raw: string): number | undefined {
  const match = DURATION_RE.exec(raw.trim().toLowerCase());
  if (!match) return undefined;
  const ms = Math.round(Number(match[1]) * DURATION_UNITS[match[2] ?? 's']!);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** `owner/repo#12` or a strict `https://github.com/owner/repo/pull/12` URL. */
export function parseNativeWatchPrRef(raw: string): { repo: string; number: number } | undefined {
  const trimmed = raw.trim();
  const fromUrl = parseGitHubPrWorkLinkFromUrl(trimmed);
  if (fromUrl) return { repo: fromUrl.repo, number: fromUrl.number };
  const match = PR_SHORTHAND_RE.exec(trimmed);
  if (!match || match[2] === '.' || match[2] === '..') return undefined;
  return { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) };
}

function boundedText(value: unknown, name: string, max: number): Parsed<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string') return fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) return fail(`${name} must be at most ${max} characters`);
  return { ok: true, value: trimmed || undefined };
}

function uniqueList<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  name: string,
  fallback: readonly T[],
): Parsed<T[]> {
  if (value === undefined) return { ok: true, value: [...fallback].sort() };
  if (!Array.isArray(value) || value.length === 0) return fail(`${name} must be a non-empty list`);
  const bad = value.find((entry) => typeof entry !== 'string' || !allowed.has(entry));
  if (bad !== undefined) return fail(`Unknown ${name} value ${String(bad)}`);
  return { ok: true, value: [...new Set(value as T[])].sort() };
}

function intIn(value: unknown, name: string, min: number, max: number): Parsed<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    return fail(`${name} must be an integer from ${min} to ${max}`);
  return { ok: true, value };
}

function normalizeTimer(input: Record<string, unknown>, nowMs: number): Parsed<string> {
  const L = NATIVE_SESSION_WATCH_LIMITS;
  if ((input.afterMs === undefined) === (input.fireAt === undefined))
    return fail('timer watch needs exactly one of afterMs or fireAt');
  if (input.afterMs !== undefined) {
    const after = intIn(input.afterMs, 'afterMs', L.minAfterMs, L.maxAfterMs);
    return after.ok ? { ok: true, value: new Date(nowMs + after.value).toISOString() } : after;
  }
  const at = typeof input.fireAt === 'string' ? Date.parse(input.fireAt) : NaN;
  if (!Number.isFinite(at)) return fail('fireAt must be an ISO timestamp');
  if (at - nowMs > L.maxAfterMs) return fail('fireAt is too far in the future');
  return { ok: true, value: new Date(Math.max(at, nowMs + L.minAfterMs)).toISOString() };
}

/** Validates and canonicalizes a create spec; `timer.afterMs` resolves against `nowMs`. */
export function normalizeNativeSessionWatchSpec(
  value: unknown,
  nowMs: number,
): Parsed<NativeSessionWatchSpec> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('watch must be an object');
  const input = value as Record<string, unknown>;
  const L = NATIVE_SESSION_WATCH_LIMITS;
  switch (input.kind) {
    case 'run': {
      if (typeof input.runId !== 'string' || !RUN_ID_RE.test(input.runId))
        return fail('runId must be a run id');
      const states = uniqueList(input.states, RUN_WATCH_STATES, 'states', [
        ...NATIVE_RUN_WATCH_DEFAULT_STATES,
      ]);
      return states.ok
        ? { ok: true, value: { kind: 'run', runId: input.runId, states: states.value } }
        : states;
    }
    case 'pr': {
      const ref = typeof input.pr === 'string' ? parseNativeWatchPrRef(input.pr) : undefined;
      if (!ref) return fail('pr must be owner/repo#number or a GitHub pull URL');
      const on = uniqueList<NativeSessionPrWatchTrigger>(input.on, PR_TRIGGERS, 'on', [
        'ci-settled',
        'merged',
      ]);
      return on.ok ? { ok: true, value: { kind: 'pr', ...ref, on: on.value } } : on;
    }
    case 'timer': {
      const fireAt = normalizeTimer(input, nowMs);
      return fireAt.ok ? { ok: true, value: { kind: 'timer', fireAt: fireAt.value } } : fireAt;
    }
    case 'interval': {
      const every = intIn(input.intervalMs, 'intervalMs', L.minIntervalMs, L.maxIntervalMs);
      if (!every.ok) return every;
      const ticks = intIn(input.maxTicks, 'maxTicks', 1, L.maxTicks);
      if (!ticks.ok) return ticks;
      return {
        ok: true,
        value: { kind: 'interval', intervalMs: every.value, maxTicks: ticks.value },
      };
    }
    default:
      // A quota watch never passes here: the gateway builds its spec from what the host reports.
      return fail('watch.kind must be run, pr, timer or interval');
  }
}

export interface NormalizedNativeSessionWatchCreate {
  sessionId: string;
  executionNodeId: string;
  spec: NativeSessionWatchSpec;
  label?: string;
  prompt?: string;
  idempotencyKey?: string;
}

const CREATE_KEYS = new Set([
  'sessionId',
  'executionNodeId',
  'watch',
  'label',
  'prompt',
  'idempotencyKey',
]);

export function normalizeNativeSessionWatchCreate(
  value: unknown,
  nowMs: number,
): Parsed<NormalizedNativeSessionWatchCreate> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('Expected watch create parameters');
  const params = value as Record<string, unknown>;
  const unknown = Object.keys(params).find((key) => !CREATE_KEYS.has(key));
  if (unknown) return fail(`Unknown parameter ${unknown}`);
  if (!isNativeSessionId(params.sessionId))
    return fail('sessionId must be a lowercase session UUID');
  if (params.executionNodeId !== undefined && typeof params.executionNodeId !== 'string')
    return fail('executionNodeId must be a string');
  const L = NATIVE_SESSION_WATCH_LIMITS;
  const spec = normalizeNativeSessionWatchSpec(params.watch, nowMs);
  if (!spec.ok) return spec;
  const label = boundedText(params.label, 'label', L.labelMaxChars);
  if (!label.ok) return label;
  if (label.value && /[\r\n]/u.test(label.value)) return fail('label must be a single line');
  const prompt = boundedText(params.prompt, 'prompt', L.promptMaxChars);
  if (!prompt.ok) return prompt;
  const key = boundedText(params.idempotencyKey, 'idempotencyKey', L.idempotencyKeyMaxChars);
  if (!key.ok) return key;
  return {
    ok: true,
    value: {
      sessionId: params.sessionId,
      executionNodeId: params.executionNodeId || 'local',
      spec: spec.value,
      ...(label.value ? { label: label.value } : {}),
      ...(prompt.value ? { prompt: prompt.value } : {}),
      ...(key.value ? { idempotencyKey: key.value } : {}),
    },
  };
}

/** Whether a PR watch needs PR monitoring and stays armed after a wake. */
export function watchesPrSignals(spec: NativeSessionWatchSpec): boolean {
  return spec.kind === 'pr' && spec.on.some((on) => on !== 'ci-settled' && on !== 'merged');
}

/** Same trigger target, so a second identical active watch is a duplicate. */
export function sameNativeSessionWatchTarget(
  a: NativeSessionWatchSpec,
  b: NativeSessionWatchSpec,
): boolean {
  if (a.kind === 'run' && b.kind === 'run')
    return a.runId === b.runId && a.states.join() === b.states.join();
  if (a.kind === 'pr' && b.kind === 'pr')
    return (
      a.repo.toLowerCase() === b.repo.toLowerCase() &&
      a.number === b.number &&
      a.on.join() === b.on.join()
    );
  if (a.kind === 'quota' && b.kind === 'quota') return a.failedCommandId === b.failedCommandId;
  return false;
}

/** Short human target: `run abc12345`, `PR o/r#12`, `timer`, `every 5m (3/12)`. */
export function describeNativeSessionWatch(
  watch: Pick<NativeSessionWatch, 'spec' | 'ticks' | 'feedbackPausedAt'>,
): string {
  const { spec } = watch;
  switch (spec.kind) {
    case 'run':
      return `run ${spec.runId} -> ${spec.states.join('|')}`;
    case 'pr':
      return `PR ${spec.repo}#${spec.number} -> ${spec.on.join('|')}${watch.feedbackPausedAt ? ' (feedback paused)' : ''}`;
    case 'timer':
      return `timer at ${spec.fireAt}`;
    case 'interval':
      return `every ${formatNativeWatchDuration(spec.intervalMs)} (${watch.ticks}/${spec.maxTicks})`;
    case 'quota':
      return spec.attempt
        ? `auto-resume retry ${spec.attempt}/${NATIVE_QUOTA_RETRY_MS.length}`
        : `auto-resume at limit reset ${spec.resetsAt}`;
  }
}

export function formatNativeWatchDuration(ms: number): string {
  const units: Array<[string, number]> = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1_000],
  ];
  for (const [unit, size] of units) if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  return ms >= 1_000 ? `${Math.round(ms / 1_000)}s` : `${ms}ms`;
}

/** Wake text delivered into the session queue: `[watch:run] <label>: run x reached done. <prompt>`. */
export function formatNativeSessionWatchWake(
  watch: Pick<NativeSessionWatch, 'id' | 'spec' | 'label' | 'prompt'>,
  reason: string,
): string {
  const head = `[watch:${watch.spec.kind}] ${watch.label ? `${watch.label}: ` : ''}${reason}`;
  const tail = ` (watch ${watch.id})`;
  return watch.prompt ? `${head}${tail}\n\n${watch.prompt}` : `${head}${tail}`;
}
