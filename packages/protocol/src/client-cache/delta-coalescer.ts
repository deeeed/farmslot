import { afterForegroundPaint } from '../performance/paint.js';
import type { PerformanceRecorder } from '../performance/recorder.js';
import type {
  NativeConversationUpdate,
  NativeSessionEvent,
  NativeSessionInfo,
} from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';

export const DEFAULT_DELTA_NOTIFY_COALESCE_MS = 60;

const STREAMING_DELTA_EVENT_TYPES = new Set<NativeSessionEvent['type']>([
  'text.delta',
  'thinking.delta',
  'tool.output.delta',
]);

export function isCoalesceableStreamingDelta(
  update: Exclude<NativeConversationUpdate, { kind: 'terminal' }>,
  previousState: NativeSessionInfo['state'] | undefined,
  nextState: NativeSessionInfo['state'],
): boolean {
  if (update.kind !== 'delta') return false;
  if (nextState !== previousState) return false;
  if (update.page.commands !== undefined || update.page.pendingRequests !== undefined) return false;
  const events = update.page.events;
  if (events.length === 0) return false;
  return events.every((event) => STREAMING_DELTA_EVENT_TYPES.has(event.type));
}

export interface DeltaCoalescerEntry<TState> {
  state: TState;
  listeners: ReadonlySet<(state: TState) => void>;
  paints: Set<() => void>;
}

interface EntryCoalesceState {
  timer?: ReturnType<typeof setTimeout>;
  pending: boolean;
  pendingTextPaint?: { received: number; metricEpoch: number };
}

export interface DeltaCoalescerOptions {
  coalesceMs?: number;
  metrics?: PerformanceRecorder;
  afterPaint?: (paint: () => void) => (() => void) | undefined;
  isDisposed: () => boolean;
  isForeground: () => boolean;
}

export interface DeltaCoalescer<TEntry extends DeltaCoalescerEntry<TState>, TState> {
  notify(entry: TEntry): void;
  schedule(entry: TEntry): void;
  flush(entry: TEntry): void;
  cancel(entry: TEntry, clearTextPaint?: boolean): void;
  recordTextPaint(entry: TEntry, received: number, metricEpoch: number): void;
}

/** Coalesces high-frequency streaming delta notifications while measuring render paint accurately. */
export function createDeltaCoalescer<TEntry extends DeltaCoalescerEntry<TState>, TState>(
  options: DeltaCoalescerOptions,
): DeltaCoalescer<TEntry, TState> {
  const coalesceMs = options.coalesceMs ?? DEFAULT_DELTA_NOTIFY_COALESCE_MS;
  const states = new WeakMap<TEntry, EntryCoalesceState>();

  const stateFor = (entry: TEntry): EntryCoalesceState => {
    let current = states.get(entry);
    if (!current) {
      current = { pending: false };
      states.set(entry, current);
    }
    return current;
  };

  const armTextPaintProbe = (entry: TEntry, state: EntryCoalesceState) => {
    const probe = state.pendingTextPaint;
    state.pendingTextPaint = undefined;
    const metrics = options.metrics;
    if (
      !probe ||
      !metrics ||
      options.isDisposed() ||
      !entry.listeners.size ||
      !options.isForeground()
    )
      return;
    let cancel: (() => void) | undefined;
    cancel = (options.afterPaint ?? afterForegroundPaint)(() => {
      if (cancel) entry.paints.delete(cancel);
      if (
        !options.isDisposed() &&
        entry.listeners.size &&
        metrics.epoch === probe.metricEpoch &&
        options.isForeground()
      ) {
        metrics.observe(
          'farmslot_native_text_render_seconds',
          {
            method: Methods.NATIVE_SESSION_SUBSCRIBE,
            cache_source: 'network',
            action_class: 'interactive-read',
          },
          metrics.clock() - probe.received,
        );
      }
    });
    if (cancel) entry.paints.add(cancel);
  };

  const deliver = (entry: TEntry) => {
    for (const listener of entry.listeners) listener(entry.state);
    const current = states.get(entry);
    if (current) armTextPaintProbe(entry, current);
  };

  const cancel = (entry: TEntry, clearTextPaint = false) => {
    const current = states.get(entry);
    if (!current) return;
    if (current.timer !== undefined) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
    current.pending = false;
    if (clearTextPaint) current.pendingTextPaint = undefined;
  };

  const notify = (entry: TEntry) => {
    cancel(entry);
    deliver(entry);
  };

  const flush = (entry: TEntry) => {
    if (!states.get(entry)?.pending) return;
    notify(entry);
  };

  const schedule = (entry: TEntry) => {
    if (coalesceMs <= 0) {
      notify(entry);
      return;
    }
    const current = stateFor(entry);
    current.pending = true;
    if (current.timer !== undefined) return;
    current.timer = setTimeout(() => {
      current.timer = undefined;
      if (!options.isDisposed() && current.pending) {
        current.pending = false;
        deliver(entry);
      }
    }, coalesceMs);
  };

  const recordTextPaint = (entry: TEntry, received: number, metricEpoch: number) => {
    const current = stateFor(entry);
    current.pendingTextPaint ??= { received, metricEpoch };
  };

  return { notify, schedule, flush, cancel, recordTextPaint };
}
