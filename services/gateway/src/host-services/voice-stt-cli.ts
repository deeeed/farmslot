// host-services/voice-stt-cli.ts — argv-only local whisper-cli execution for opt-in voice STT.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  measureManagedOperation,
  registerHostOperations,
  withHostOperation,
} from '../observability/performance.js';

const execFileAsync = promisify(execFile);

export const VOICE_STT_CLI_OPERATION = 'voiceStt.whisperCli';
registerHostOperations([VOICE_STT_CLI_OPERATION]);

export interface VoiceSttCliOptions {
  timeout: number;
  maxBuffer: number;
  windowsHide: boolean;
  signal?: AbortSignal;
}

/** Run the operator-configured whisper CLI binary via execFile (never a shell). */
export function runVoiceSttCli(
  executable: string,
  args: readonly string[],
  options: VoiceSttCliOptions,
): Promise<{ stdout: string; stderr: string }> {
  return withHostOperation(VOICE_STT_CLI_OPERATION, () =>
    measureManagedOperation('exec', 'other', () =>
      execFileAsync(executable, [...args], { ...options, encoding: 'utf8' }),
    ),
  );
}
