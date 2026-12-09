const MAX_TRACKED_PANES = 512;
const MAX_TRACKED_STREAMS_PER_PANE = 16;

export interface PaneInputSequenceTracker {
  get(paneId: string, stream: string): number | undefined;
  remember(paneId: string, stream: string, seqN: number): number;
  invalidate(paneId: string, stream?: string): void;
}

/**
 * Shared in-memory per-pane sequence tracker used by both `tmux.send` and the persistent
 * `tmux -C` control-mode writer so neither path can rely on a stale sequence cache after
 * the other writer delivers or encounters an uncertain write.
 */
export function createPaneInputSequenceTracker(): PaneInputSequenceTracker {
  const panes = new Map<string, Map<string, number>>();
  return {
    get(paneId, stream) {
      return panes.get(paneId)?.get(stream);
    },
    remember(paneId, stream, seqN) {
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
  };
}

export const sharedPaneInputSequenceTracker = createPaneInputSequenceTracker();
