// Video recording support every platform shares: the runner's recording-target
// provider (the platform resolves the target) and capture-helper capability checks.
import { spawnSync } from 'node:child_process';

import type {
  RecordingTarget,
  RecordingTargetContext,
  RecordingTargetProvider,
} from '@farmslot/recipe-runner';

import { harnessAdapter, harnessAdapters } from './adapters.js';

/** The runner's `--record-video` target, resolved by the adapter's `recording`. */
export function createRecordingTargetProvider(adapter: string): RecordingTargetProvider {
  return {
    async resolveRecordingTarget(context: RecordingTargetContext): Promise<RecordingTarget> {
      const recording = harnessAdapter(adapter).recording;
      // `run` and `call` refuse this before execution; the throw guards other callers.
      if (!recording || !adapterRecords(adapter))
        throw new Error(recordingUnsupportedMessage(adapter));
      return recording.target(context);
    },
  };
}

/**
 * The capability refusal for `--record-video` on an adapter that has no `recording`
 * or declares its target unsupported, or undefined when the adapter records.
 */
export function recordingUnsupported(
  adapter: string,
): { code: 'RECORDING_UNSUPPORTED'; message: string; userAction: string } | undefined {
  if (adapterRecords(adapter)) return undefined;
  const recorders = harnessAdapters().list().filter(adapterRecords);
  return {
    code: 'RECORDING_UNSUPPORTED',
    message: recordingUnsupportedMessage(adapter),
    userAction:
      "rerun without --record-video; for visual evidence use the adapter's own screenshot action where its manifest has one" +
      (recorders.length > 0
        ? `, or an adapter that records: ${recorders.join(', ')}`
        : '; no registered adapter records'),
  };
}

/** The refusal a run failure carries when it came from the guard above. */
export function recordingUnsupportedFailure(
  output: string,
): ReturnType<typeof recordingUnsupported> {
  const adapter = /--record-video is not implemented for the (\S+) adapter\./u.exec(output)?.[1];
  return adapter && harnessAdapters().has(adapter) ? recordingUnsupported(adapter) : undefined;
}

// recordingUnsupportedFailure parses this exact message: rewording it here
// without updating that pattern disables the net in checkHealBounds.
function recordingUnsupportedMessage(adapter: string): string {
  const reason = harnessAdapter(adapter).recording?.unsupportedReason?.trim();
  return `--record-video is not implemented for the ${adapter} adapter.${reason ? ` ${reason}` : ''}`;
}

function adapterRecords(adapter: string): boolean {
  const { recording } = harnessAdapter(adapter);
  return Boolean(recording && !recording.unsupportedReason?.trim());
}

export function captureHelperSupportsRecordSessionSnapshots(projectRoot: string): boolean {
  return captureHelperSupportsCapability(projectRoot, 'record_session_snapshot');
}

/** Whether `capture-helper version --json` lists `capability`. */
export function captureHelperSupportsCapability(projectRoot: string, capability: string): boolean {
  const result = spawnSync(captureHelperPath(), ['version', '--json'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  if (result.status !== 0) return false;
  try {
    const parsed = JSON.parse(result.stdout) as { capabilities?: unknown };
    return Array.isArray(parsed.capabilities) && parsed.capabilities.includes(capability);
  } catch {
    return false;
  }
}

/** `CAPTURE_HELPER_PATH`, else `capture-helper` on PATH. */
export function captureHelperPath(): string {
  return process.env.CAPTURE_HELPER_PATH || 'capture-helper';
}
