import type {
  RecipeRecordingOptions,
  RecordingAdmission,
  RecordingTarget,
  RecordingTargetContext,
  VideoRecorder,
} from '@farmslot/recipe-runner';

export interface AdapterRecording {
  target(context: RecordingTargetContext): Promise<RecordingTarget>;
  // The device recorder the runner records with, when the platform has one.
  videoRecorder?(): Promise<VideoRecorder | undefined>;
  // Why the assigned target cannot record video. When set, `target` and `videoRecorder` are never
  // called, UI recipes run without video, and an explicit full-run request fails.
  unsupportedReason?: string;
}

/** The runner's recording options for a provider's `recording`; undefined when it has none. */
export async function runnerRecording(
  recording: AdapterRecording | undefined,
  admission: RecordingAdmission | undefined,
): Promise<RecipeRecordingOptions | undefined> {
  if (!recording) return undefined;
  const unsupportedReason = recording.unsupportedReason?.trim();
  if (unsupportedReason) return { unsupportedReason };
  const videoRecorder = await recording.videoRecorder?.();
  return {
    admission,
    targetProvider: { resolveRecordingTarget: (context) => recording.target(context) },
    ...(videoRecorder ? { videoRecorder } : {}),
  };
}
