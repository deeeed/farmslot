// The Observable Work unit a live chat session reports (docs/specs/observable-work-v1.md), read by
// the node that owns the session's worktree. A bounded summary: never a note, a path or evidence.

export const NATIVE_SESSION_OBSERVABLE_WORK_STATES = [
  'queued',
  'running',
  'blocked',
  'done',
  'failed',
  'cancelled',
] as const;
export type NativeSessionObservableWorkState =
  (typeof NATIVE_SESSION_OBSERVABLE_WORK_STATES)[number];

/** Whether a unit in this state has ended. */
export const isNativeSessionWorkOver = (state: NativeSessionObservableWorkState): boolean =>
  state === 'done' || state === 'failed' || state === 'cancelled';

export const NATIVE_SESSION_OBSERVABLE_WORK_STEP_STATUSES = [
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
] as const;
export type NativeSessionObservableWorkStepStatus =
  (typeof NATIVE_SESSION_OBSERVABLE_WORK_STEP_STATUSES)[number];

export interface NativeSessionObservableWorkStep {
  id: string;
  title: string;
  status: NativeSessionObservableWorkStepStatus;
}

/** Characters (code points) of each text, the largest step count and the most named steps. */
export const NATIVE_SESSION_OBSERVABLE_WORK_CAPS = {
  title: 120,
  currentStep: 120,
  ask: 160,
  steps: 10_000,
  stepTitle: 120,
  namedSteps: 20,
} as const;

/** Whether the unit's proof holds for the commit the worktree is on now. */
export const NATIVE_SESSION_WORK_FRESHNESS = ['verified', 'stale', 'unverified'] as const;
export type NativeSessionWorkFreshness = (typeof NATIVE_SESSION_WORK_FRESHNESS)[number];

/** A finished unit that an open one has taken the place of. */
export type NativeSessionEndedWork = Pick<
  NativeSessionObservableWork,
  'id' | 'title' | 'state' | 'updatedAt'
>;

export interface NativeSessionObservableWork {
  id: string;
  title: string;
  state: NativeSessionObservableWorkState;
  /** Present together, when the unit has a plan. */
  done?: number;
  total?: number;
  currentStep?: string;
  /** The plan's named steps, `total` of them. Absent for a unit that only counts. */
  steps?: NativeSessionObservableWorkStep[];
  /** The unit's open question. Absent once it has a reply. */
  ask?: { text: string };
  /**
   * Names the question a blocked unit stopped for, also once it has a reply. Absent for a block
   * without a question, and from a host that predates it.
   */
  question?: string;
  /** The newest finished unit, while this one is open. Absent from a host that predates it. */
  ended?: NativeSessionEndedWork;
  /** All three proof checks hold: bytes verified, target matches, run passed. */
  verifiedPass: boolean;
  /** Present when the unit has a proof. `stale`: HEAD is no longer the commit it was made for. */
  freshness?: NativeSessionWorkFreshness;
  /**
   * First 12 characters of the worktree's HEAD, read to judge proofs. Present when this unit or a
   * past one of the same chat has a proof, so a commit is a new read of the past one too.
   */
  headSha?: string;
  /** Unix milliseconds of the snapshot. */
  updatedAt: number;
  /** The snapshot's own revision number. Absent from a host that predates it. */
  seq?: number;
  /** How many units the session has finished as `done`. Absent from a host that predates it. */
  unitCount?: number;
}

export interface NativeSessionObservableWorkRequest {
  /**
   * Standalone sessions only. True adds the short Observable Work rule to the session's
   * instructions. Older hosts ignore it.
   */
  observableWork?: boolean;
}

/** A unit's id: 32 lowercase hex characters. */
export const NATIVE_SESSION_WORK_ID = /^[0-9a-f]{32}$/;
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const QUESTION_ID = /^q[1-9][0-9]{0,15}$/;
const SHORT_SHA = /^[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function boundedText(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    !CONTROL.test(value) &&
    [...value].length <= max
  );
}

function wholeNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function workState(value: unknown): NativeSessionObservableWorkState | undefined {
  return NATIVE_SESSION_OBSERVABLE_WORK_STATES.find((state) => state === value);
}

/** The named steps rebuilt from their known fields, or undefined when any of them is malformed. */
function namedSteps(value: unknown): NativeSessionObservableWorkStep[] | undefined {
  const caps = NATIVE_SESSION_OBSERVABLE_WORK_CAPS;
  if (!Array.isArray(value) || value.length < 1 || value.length > caps.namedSteps) return undefined;
  const steps = new Map<string, NativeSessionObservableWorkStep>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return undefined;
    const { id, title, status: reported }: Record<string, unknown> = { ...entry };
    const status = NATIVE_SESSION_OBSERVABLE_WORK_STEP_STATUSES.find((item) => item === reported);
    if (typeof id !== 'string' || !STEP_ID.test(id) || steps.has(id) || !status) return undefined;
    if (!boundedText(title, caps.stepTitle)) return undefined;
    steps.set(id, { id, title, status });
  }
  return [...steps.values()];
}

/** Named steps carry the counts, so a summary whose counts say something else is not trusted. */
function countsMatch(
  steps: readonly NativeSessionObservableWorkStep[],
  { done, total, currentStep }: NativeSessionObservableWork,
): boolean {
  const finished = steps.filter(({ status }) => status === 'done' || status === 'skipped');
  const active = steps.find(({ status }) => status === 'in_progress');
  return total === steps.length && done === finished.length && currentStep === active?.title;
}

function openAsk(ask: unknown): NativeSessionObservableWork['ask'] {
  if (!ask || typeof ask !== 'object' || !('text' in ask)) return undefined;
  return boundedText(ask.text, NATIVE_SESSION_OBSERVABLE_WORK_CAPS.ask)
    ? { text: ask.text }
    : undefined;
}

function endedWork(value: unknown): NativeSessionEndedWork | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { id, title, state: reported, updatedAt }: Record<string, unknown> = { ...value };
  const state = workState(reported);
  if (typeof id !== 'string' || !NATIVE_SESSION_WORK_ID.test(id)) return undefined;
  if (!state || !isNativeSessionWorkOver(state)) return undefined;
  if (!boundedText(title, NATIVE_SESSION_OBSERVABLE_WORK_CAPS.title)) return undefined;
  if (!wholeNumber(updatedAt, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  return { id, title, state, updatedAt };
}

/** What a parent is told once, or undefined when either field is malformed. */
function workMarks(
  { question, ended: reported }: Record<string, unknown>,
  state: NativeSessionObservableWorkState,
): Pick<NativeSessionObservableWork, 'question' | 'ended'> | undefined {
  const marks: Pick<NativeSessionObservableWork, 'question' | 'ended'> = {};
  if (question !== undefined) {
    if (state !== 'blocked' || typeof question !== 'string' || !QUESTION_ID.test(question))
      return undefined;
    marks.question = question;
  }
  if (reported !== undefined) {
    const ended = isNativeSessionWorkOver(state) ? undefined : endedWork(reported);
    if (!ended) return undefined;
    marks.ended = ended;
  }
  return marks;
}

/** The optional counters, or undefined when either is malformed. */
function unitCounters({
  seq,
  unitCount,
}: Record<string, unknown>): Pick<NativeSessionObservableWork, 'seq' | 'unitCount'> | undefined {
  const counters: Pick<NativeSessionObservableWork, 'seq' | 'unitCount'> = {};
  if (seq !== undefined) {
    if (!wholeNumber(seq, 1, Number.MAX_SAFE_INTEGER)) return undefined;
    counters.seq = seq;
  }
  if (unitCount !== undefined) {
    if (!wholeNumber(unitCount, 0, Number.MAX_SAFE_INTEGER)) return undefined;
    counters.unitCount = unitCount;
  }
  return counters;
}

/** What the proof stands for now, or undefined when either field is malformed. */
function proofCommit(
  { freshness: reported, headSha }: Record<string, unknown>,
  verifiedPass: boolean,
): Pick<NativeSessionObservableWork, 'freshness' | 'headSha'> | undefined {
  const commit: Pick<NativeSessionObservableWork, 'freshness' | 'headSha'> = {};
  if (reported !== undefined) {
    const freshness = NATIVE_SESSION_WORK_FRESHNESS.find((item) => item === reported);
    // A pass and its freshness are one check: a summary where they disagree is not trusted.
    if (!freshness || (freshness === 'verified') !== verifiedPass) return undefined;
    commit.freshness = freshness;
  }
  if (headSha !== undefined) {
    if (typeof headSha !== 'string' || !SHORT_SHA.test(headSha)) return undefined;
    commit.headSha = headSha;
  }
  return commit;
}

/**
 * A host-reported summary, rebuilt from its known fields only. Any malformed or oversized field
 * makes the whole summary absent, so a client never renders a half-trusted one.
 */
export function normalizeNativeSessionObservableWork(
  value: unknown,
): NativeSessionObservableWork | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const caps = NATIVE_SESSION_OBSERVABLE_WORK_CAPS;
  const input: Record<string, unknown> = { ...value };
  const { id, title, done, total, currentStep, ask, verifiedPass, updatedAt } = input;
  const state = workState(input.state);
  if (typeof id !== 'string' || !NATIVE_SESSION_WORK_ID.test(id) || !state) return undefined;
  if (!boundedText(title, caps.title) || typeof verifiedPass !== 'boolean') return undefined;
  if (!wholeNumber(updatedAt, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  const work: NativeSessionObservableWork = { id, title, state, verifiedPass, updatedAt };
  if (done !== undefined || total !== undefined) {
    if (!wholeNumber(total, 1, caps.steps) || !wholeNumber(done, 0, caps.steps)) return undefined;
    work.done = done;
    work.total = total;
  }
  if (currentStep !== undefined) {
    if (!boundedText(currentStep, caps.currentStep)) return undefined;
    work.currentStep = currentStep;
  }
  if (input.steps !== undefined) {
    const steps = namedSteps(input.steps);
    if (!steps || !countsMatch(steps, work)) return undefined;
    work.steps = steps;
  }
  const counters = unitCounters(input);
  const commit = proofCommit(input, verifiedPass);
  const marks = workMarks(input, state);
  if (!counters || !commit || !marks) return undefined;
  Object.assign(work, counters, commit, marks);
  if (ask !== undefined) {
    const open = state === 'blocked' && openAsk(ask);
    if (!open) return undefined;
    work.ask = open;
  }
  return work;
}

export const NATIVE_SESSION_WORK_STEP_WORDS: Readonly<
  Record<NativeSessionObservableWorkStepStatus, { mark: string; statusLabel: string }>
> = {
  pending: { mark: '○', statusLabel: 'Pending' },
  in_progress: { mark: '●', statusLabel: 'In progress' },
  done: { mark: '✓', statusLabel: 'Done' },
  skipped: { mark: '–', statusLabel: 'Skipped' },
  failed: { mark: '✕', statusLabel: 'Failed' },
};

export interface NativeSessionObservableWorkStepView extends NativeSessionObservableWorkStep {
  mark: string;
  statusLabel: string;
}

/** What Command Center and Companion show for a unit, worded and computed once. */
export interface NativeSessionObservableWorkView {
  /** `3/7`, or empty without a plan. */
  counts: string;
  /** The plan's progress, absent without one. `done` may exceed `total` in the unit. */
  progress?: { completed: number; total: number; percent: number };
  /** One entry per step, for a segmented bar. Absent for a plan of more than 20 counted steps. */
  segments?: NativeSessionObservableWorkStepStatus[];
  /** The current or next step while the unit is open, else its title. */
  label: string;
  stateLabel: string;
  needsDecision: boolean;
  verified: boolean;
  /** It was proven, and commits since then left the proof behind. */
  stale: boolean;
  accessibleLabel: string;
  /** The checklist, absent for a unit that only counts. */
  steps?: NativeSessionObservableWorkStepView[];
}

function workSegments({
  steps,
  done = 0,
  total = 0,
  state,
}: NativeSessionObservableWork): NativeSessionObservableWorkStepStatus[] | undefined {
  if (steps) return steps.map(({ status }) => status);
  if (total < 1 || total > NATIVE_SESSION_OBSERVABLE_WORK_CAPS.namedSteps) return undefined;
  // A unit that only counts still has one step under way while it runs.
  return Array.from({ length: total }, (_, index) => {
    if (index < done) return 'done';
    return index === done && state === 'running' ? 'in_progress' : 'pending';
  });
}

export function nativeSessionObservableWorkView(
  work: NativeSessionObservableWork,
): NativeSessionObservableWorkView {
  const { title, state, done, total, currentStep, ask, steps } = work;
  const planned = done !== undefined && total !== undefined && total > 0;
  const completed = planned ? Math.min(done, total) : 0;
  const counts = planned ? `${done}/${total}` : '';
  const needsDecision = ask !== undefined;
  const verified = work.verifiedPass === true;
  const stale = work.freshness === 'stale';
  const ended = isNativeSessionWorkOver(state);
  const stateLabel = state[0]!.toUpperCase() + state.slice(1);
  const next = steps?.find(({ status }) => status === 'pending')?.title;
  const label = (!ended && (currentStep || (next && `Next: ${next}`))) || title;
  const segments = workSegments(work);
  return {
    counts,
    ...(planned
      ? { progress: { completed, total, percent: Math.round((completed / total) * 100) } }
      : {}),
    ...(segments ? { segments } : {}),
    label,
    stateLabel,
    needsDecision,
    verified,
    stale,
    accessibleLabel: [
      title,
      stateLabel,
      ...(planned ? [`${done} of ${total} steps done`] : []),
      ...(label === title ? [] : [label]),
      ...(ask ? [`Needs decision: ${ask.text}`] : []),
      ...(verified ? ['Verified'] : []),
      ...(stale ? ['Proof is stale'] : []),
    ].join(' · '),
    ...(work.steps
      ? {
          steps: work.steps.map((step) => ({
            ...step,
            ...NATIVE_SESSION_WORK_STEP_WORDS[step.status],
          })),
        }
      : {}),
  };
}
