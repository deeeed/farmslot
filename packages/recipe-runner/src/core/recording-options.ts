import {
  DEFAULT_RECORDED_EVIDENCE_POLICY,
  type RecordedEvidenceState,
  type RecordingSegmentRef,
} from '@farmslot/protocol';

import type {
  RecipeRecordingOptions,
  RecipeRunRequest,
  RecipeVideoRecordingOptions,
} from './types.js';

export type ResolvedVideoOptions = RecipeVideoRecordingOptions & { mode: 'off' | 'full-run' };

/** Resolve the caller's recording request against what the recipe needs and the target supports. */
export function resolveVideoRecording(
  request: Pick<RecipeRunRequest, 'recordVideo' | 'recordingReason'>,
  needsUi: boolean,
  recording: RecipeRecordingOptions | undefined,
): { videoOptions: ResolvedVideoOptions; recordingRequired: boolean; unsupportedReason?: string } {
  const { recordVideo, recordingReason } = request;
  const unsupportedReason = recording?.unsupportedReason?.trim();
  if (!unsupportedReason)
    return {
      videoOptions: normalizeVideoRecordingOptions(recordVideo, needsUi, recordingReason),
      recordingRequired: needsUi,
    };
  const mode = requestedVideoMode(recordVideo) ?? 'off';
  if (mode === 'full-run')
    throw new Error(
      `Full-run video was requested, but this target cannot record it: ${unsupportedReason}`,
    );
  if (mode !== 'auto') normalizeVideoRecordingMode(mode);
  const callerReason =
    (typeof recordVideo === 'object' ? recordVideo.reason : undefined) ?? recordingReason;
  return {
    videoOptions: { mode: 'off', reason: callerReason?.trim() || unsupportedReason },
    recordingRequired: false,
    unsupportedReason,
  };
}

function normalizeVideoRecordingOptions(
  input: RecipeRunRequest['recordVideo'],
  needsUi: boolean,
  reason?: string,
): ResolvedVideoOptions {
  if (input === undefined && !needsUi) return { mode: 'off' };
  if (input === false || input === 'off' || (typeof input === 'object' && input.mode === 'off')) {
    const offReason = (typeof input === 'object' ? input.reason : undefined) ?? reason;
    if (needsUi && !offReason?.trim())
      throw new Error('Disabling UI recording requires recordingReason.');
    return { mode: 'off', ...(offReason ? { reason: offReason } : {}) };
  }
  const options = {
    maxFps: DEFAULT_RECORDED_EVIDENCE_POLICY.maxFps,
    maxSize: DEFAULT_RECORDED_EVIDENCE_POLICY.maxSize,
    maxDurationMs: DEFAULT_RECORDED_EVIDENCE_POLICY.maxDurationMs,
    maxBytes: DEFAULT_RECORDED_EVIDENCE_POLICY.maxBytes,
    stillFormat: DEFAULT_RECORDED_EVIDENCE_POLICY.stillFormat,
    ...(typeof input === 'object' ? input : {}),
    mode: normalizeVideoRecordingMode(requestedVideoMode(input) ?? 'full-run').mode,
  };
  if (options.stillFormat !== 'webp' && options.stillFormat !== 'png')
    throw new Error(
      `Recording stillFormat must be webp or png, got ${JSON.stringify(options.stillFormat)}.`,
    );
  for (const key of ['maxFps', 'maxSize', 'maxDurationMs', 'maxBytes'] as const) {
    if (!Number.isFinite(options[key]) || options[key] <= 0)
      throw new Error(`Recording ${key} must be finite and positive.`);
  }
  if (
    options.maxDurationMs > DEFAULT_RECORDED_EVIDENCE_POLICY.maxDurationMs ||
    options.maxBytes > DEFAULT_RECORDED_EVIDENCE_POLICY.maxBytes
  )
    throw new Error('Recording policy exceeds the execution duration/byte limits.');
  return options;
}

/** The mode the caller asked for: `true` or options without a mode mean full-run; undefined means none. */
function requestedVideoMode(input: RecipeRunRequest['recordVideo']): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'boolean') return input ? 'full-run' : 'off';
  return typeof input === 'string' ? input : (input.mode ?? 'full-run');
}

function normalizeVideoRecordingMode(mode: unknown): { mode: 'off' | 'full-run' } {
  if (mode === 'off') return { mode: 'off' };
  if (mode === 'full-run') return { mode: 'full-run' };
  if (mode === 'proof-window' || mode === 'proof_window') {
    throw new Error(
      'recordVideo proof-window mode is reserved for future focused clips; use full-run for phase 1.',
    );
  }
  throw new Error(`recordVideo mode must be full-run or off, got ${JSON.stringify(mode)}.`);
}

/** What the finished run's ledger states about its recording. */
export function recordedEvidenceState(
  { mode, reason }: ResolvedVideoOptions,
  required: boolean,
  segments: RecordingSegmentRef[],
  interrupted: boolean,
): RecordedEvidenceState {
  const captured = segments.length ? 'complete' : 'failed';
  const off = required ? 'explicit-off' : 'not-required';
  return {
    status: mode === 'off' ? off : interrupted ? 'incomplete' : captured,
    ...(reason ? { reason } : {}),
    segments,
  };
}
