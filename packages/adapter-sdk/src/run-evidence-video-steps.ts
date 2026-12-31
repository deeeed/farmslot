import type { RecipeRecordingTimelineDocument } from '@farmslot/protocol';

/** One step inside one recording. A step can span two recordings, and then has no single cue. */
export interface RunEvidenceVideoStep {
  traceIndex: number;
  nodeId: string;
  intent: string;
  ok: boolean;
  /** Where to seek: the step's start, or its end when it started before the first frame. */
  seekMs: number;
  /** From here the recording shows this step, until the next one starts. */
  startMs: number;
}

/** Computes a value the first time its key is read and keeps it, `null` included. */
export function readOnce<K, V>(compute: (key: K) => V): (key: K) => V {
  const known = new Map<K, { value: V }>();
  return (key) => {
    const hit = known.get(key) ?? { value: compute(key) };
    known.set(key, hit);
    return hit.value;
  };
}

/** Joins each recording's markers to its checked seek times once per model. */
export function videoStepsReader(
  timelines: ReadonlyMap<string, RecipeRecordingTimelineDocument>,
  markerSeekMs: (videoPath: string, traceIndex: number, phase: 'start' | 'end') => number | null,
): (videoPath: string) => readonly RunEvidenceVideoStep[] {
  return readOnce((videoPath) =>
    (timelines.get(videoPath)?.markers ?? [])
      .flatMap(({ traceIndex, nodeId, intent, ok }): RunEvidenceVideoStep[] => {
        const start = markerSeekMs(videoPath, traceIndex, 'start');
        const seekMs = start ?? markerSeekMs(videoPath, traceIndex, 'end');
        if (seekMs === null) return [];
        return [{ traceIndex, nodeId, intent: intent ?? nodeId, ok, seekMs, startMs: start ?? 0 }];
      })
      .sort((a, b) => a.startMs - b.startMs || a.traceIndex - b.traceIndex),
  );
}
