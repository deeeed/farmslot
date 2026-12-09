const MAX_TRACKED_PANES = 512;
const MAX_TRACKED_STREAMS_PER_PANE = 16;
const MAX_TRACKED_STREAM_BINDINGS = MAX_TRACKED_PANES * MAX_TRACKED_STREAMS_PER_PANE;
export const STALE_RECORD_GC_INTERVAL_MS = 60_000;

export interface StreamPaneBinding {
  paneId: string;
  lastSeq: number;
}

export interface PaneInputSequenceTracker {
  get(paneId: string, stream: string): number | undefined;
  getBinding(target: string, stream: string): StreamPaneBinding | undefined;
  remember(target: string, paneId: string, stream: string, seqN: number): number;
  invalidate(paneId: string, stream?: string): void;
  shouldGc(paneId: string, nowMs: number, hadStreamOnPane: boolean): boolean;
}

interface TrackedPaneState {
  streams: Map<string, number>;
  lastGcAt?: number;
}

function bindingKey(target: string, stream: string): string {
  const canonicalTarget = target.startsWith('=') ? target.slice(1) : target;
  return `${canonicalTarget}\0${stream}`;
}

/**
 * Shared in-memory per-pane sequence, stream-to-pane binding, and receipt-GC state used by
 * both `tmux.send` and the persistent `tmux -C` control-mode writer so neither path can
 * diverge on alias targets, rely on a stale sequence cache, or leak stale pane receipts.
 */
export function createPaneInputSequenceTracker(): PaneInputSequenceTracker {
  const panes = new Map<string, TrackedPaneState>();
  const bindings = new Map<string, StreamPaneBinding>();

  const touchPane = (paneId: string): TrackedPaneState => {
    const state = panes.get(paneId) ?? { streams: new Map<string, number>() };
    panes.delete(paneId);
    panes.set(paneId, state);
    if (panes.size > MAX_TRACKED_PANES) {
      panes.delete(panes.keys().next().value!);
    }
    return state;
  };

  return {
    get(paneId, stream) {
      return panes.get(paneId)?.streams.get(stream);
    },
    getBinding(target, stream) {
      return bindings.get(bindingKey(target, stream));
    },
    remember(target, paneId, stream, seqN) {
      const state = touchPane(paneId);
      const highest = Math.max(state.streams.get(stream) ?? -1, seqN);
      state.streams.delete(stream);
      state.streams.set(stream, highest);
      if (state.streams.size > MAX_TRACKED_STREAMS_PER_PANE) {
        state.streams.delete(state.streams.keys().next().value!);
      }

      const key = bindingKey(target, stream);
      const previous = bindings.get(key);
      bindings.delete(key);
      bindings.set(key, {
        paneId: previous?.paneId ?? paneId,
        lastSeq: Math.max(previous?.lastSeq ?? -1, highest),
      });
      if (bindings.size > MAX_TRACKED_STREAM_BINDINGS) {
        bindings.delete(bindings.keys().next().value!);
      }
      return highest;
    },
    invalidate(paneId, stream) {
      if (!stream) {
        panes.delete(paneId);
        return;
      }
      const state = panes.get(paneId);
      if (!state) return;
      state.streams.delete(stream);
      if (state.streams.size === 0) panes.delete(paneId);
    },
    shouldGc(paneId, nowMs, hadStreamOnPane) {
      const state = touchPane(paneId);
      const prev = state.lastGcAt;
      if (!hadStreamOnPane || prev === undefined || nowMs - prev >= STALE_RECORD_GC_INTERVAL_MS) {
        state.lastGcAt = nowMs;
        return true;
      }
      return false;
    },
  };
}

export const sharedPaneInputSequenceTracker = createPaneInputSequenceTracker();
