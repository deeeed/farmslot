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
  /** All three proof checks hold: bytes verified, target matches, run passed. */
  verifiedPass: boolean;
  /** Unix milliseconds of the snapshot. */
  updatedAt: number;
}

export interface NativeSessionObservableWorkRequest {
  /**
   * Standalone sessions only. True adds the short Observable Work rule to the session's
   * instructions. Older hosts ignore it.
   */
  observableWork?: boolean;
}

const WORK_ID = /^[0-9a-f]{32}$/;
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/;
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
  if (typeof id !== 'string' || !WORK_ID.test(id) || !state) return undefined;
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
  if (ask !== undefined) {
    if (!ask || typeof ask !== 'object' || !('text' in ask) || state !== 'blocked')
      return undefined;
    if (!boundedText(ask.text, caps.ask)) return undefined;
    work.ask = { text: ask.text };
  }
  return work;
}

const STEP_WORDS: Readonly<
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
  /** The current step while the unit is open, else its title. */
  label: string;
  stateLabel: string;
  needsDecision: boolean;
  verified: boolean;
  accessibleLabel: string;
  /** The checklist, absent for a unit that only counts. */
  steps?: NativeSessionObservableWorkStepView[];
}

export function nativeSessionObservableWorkView(
  work: NativeSessionObservableWork,
): NativeSessionObservableWorkView {
  const { title, state, done, total, currentStep, ask } = work;
  const planned = done !== undefined && total !== undefined && total > 0;
  const completed = planned ? Math.min(done, total) : 0;
  const counts = planned ? `${done}/${total}` : '';
  const needsDecision = ask !== undefined;
  const verified = work.verifiedPass === true;
  const ended = state === 'done' || state === 'failed' || state === 'cancelled';
  const stateLabel = state[0]!.toUpperCase() + state.slice(1);
  const label = (!ended && currentStep) || title;
  return {
    counts,
    ...(planned
      ? { progress: { completed, total, percent: Math.round((completed / total) * 100) } }
      : {}),
    label,
    stateLabel,
    needsDecision,
    verified,
    accessibleLabel: [
      title,
      stateLabel,
      ...(planned ? [`${done} of ${total} steps done`] : []),
      ...(label === title ? [] : [label]),
      ...(ask ? [`Needs decision: ${ask.text}`] : []),
      ...(verified ? ['Verified'] : []),
    ].join(' · '),
    ...(work.steps
      ? { steps: work.steps.map((step) => ({ ...step, ...STEP_WORDS[step.status] })) }
      : {}),
  };
}
