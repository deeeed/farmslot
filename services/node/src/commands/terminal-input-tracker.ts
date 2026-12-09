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
  const panes = new Map<string, Map<string, number>>();
  const bindings = new Map<string, StreamPaneBinding>();
  const lastGcAt = new Map<string, number>();

  return {
    get(paneId, stream) {
      return panes.get(paneId)?.get(stream);
    },
    getBinding(target, stream) {
      return bindings.get(bindingKey(target, stream));
    },
    remember(target, paneId, stream, seqN) {
      const streams = panes.get(paneId) ?? new Map<string, number>();
      const highest = Math.max(streams.get(stream) ?? -1, seqN);
      panes.delete(paneId);
      panes.set(paneId, streams);
      streams.delete(stream);
      streams.set(stream, highest);
      if (streams.size > MAX_TRACKED_STREAMS_PER_PANE) {
        streams.delete(streams.keys().next().value!);
      }
      if (panes.size > MAX_TRACKED_PANES) {
        panes.delete(panes.keys().next().value!);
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
      const streams = panes.get(paneId);
      if (!streams) return;
      streams.delete(stream);
      if (streams.size === 0) panes.delete(paneId);
    },
    shouldGc(paneId, nowMs, hadStreamOnPane) {
      const prev = lastGcAt.get(paneId);
      if (!hadStreamOnPane || prev === undefined || nowMs - prev >= STALE_RECORD_GC_INTERVAL_MS) {
        lastGcAt.set(paneId, nowMs);
        return true;
      }
      return false;
    },
  };
}

export const sharedPaneInputSequenceTracker = createPaneInputSequenceTracker();
