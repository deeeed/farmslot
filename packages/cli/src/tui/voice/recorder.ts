// recorder.ts — microphone capture through an installed command-line recorder.
// The recorder writes raw PCM to its stdout, so no audio ever touches the disk, and a recorder
// whose TUI was killed outright ends on its next write to the closed pipe.
import { spawn } from 'node:child_process';

import {
  DEFAULT_MAX_UPLOAD_BYTES,
  maxPcmBytes,
  VOICE_MAX_DURATION_MS,
  VOICE_SAMPLE_RATE,
} from './pcm.js';

/** How long a recorder gets to flush and exit before it is killed. */
const EXIT_GRACE_MS = 1_000;
const STDERR_TAIL_CHARS = 2_000;

export interface RecorderCommand {
  bin: string;
  args: readonly string[];
}

const ffmpegCommand = (format: string, input: string): RecorderCommand => ({
  bin: 'ffmpeg',
  args: [
    ...['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', 'nobuffer'],
    ...['-f', format, '-i', input],
    ...['-ac', '1', '-ar', String(VOICE_SAMPLE_RATE), '-flush_packets', '1', '-f', 's16le', '-'],
  ],
});

/** Every recorder worth trying on this system, best first. */
export function recorderCommands(platform: NodeJS.Platform = process.platform): RecorderCommand[] {
  const rec: RecorderCommand = {
    bin: 'rec',
    args: [
      // SoX holds 8 KB back by default, which is a quarter of a second of this format.
      ...['-q', '--buffer', '1600', '-t', 'raw', '-r', String(VOICE_SAMPLE_RATE), '-c', '1'],
      ...['-b', '16', '-e', 'signed-integer', '-L', '-'],
    ],
  };
  if (platform === 'darwin') return [rec, ffmpegCommand('avfoundation', ':default')];
  if (platform === 'linux')
    return [rec, ffmpegCommand('pulse', 'default'), ffmpegCommand('alsa', 'default')];
  return [rec];
}

/** A failure to record, worded for the operator. */
export class VoiceRecorderError extends Error {}

function openFailure(failures: readonly string[]): VoiceRecorderError {
  return new VoiceRecorderError(
    failures.length
      ? `Could not open the microphone. Check the default input, your terminal's Microphone permission, and the recorder (\`brew install sox\` or \`ffmpeg\`). ${failures.join('; ')}`
      : 'No audio recorder found. Run `brew install sox` (or install `ffmpeg`), then allow your terminal the Microphone permission.',
  );
}

/** One recording. It starts at once and ends by `stop`, `cancel`, its limits or the recorder. */
export class VoiceRecorder {
  /**
   * Settles once the recorder process is gone: with the PCM, or null after `cancel`.
   * Rejects with a `VoiceRecorderError` when there is no audio.
   */
  readonly finished: Promise<Buffer | null>;
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private limit = maxPcmBytes(DEFAULT_MAX_UPLOAD_BYTES);
  private ending: 'stop' | 'cancel' | undefined;
  private terminate: (() => void) | undefined;

  constructor(
    commands: readonly RecorderCommand[],
    private readonly onAudio: (chunk: Buffer) => void,
  ) {
    this.finished = this.record(commands);
  }

  get maxBytes(): number {
    return this.limit;
  }

  /** The recording ends at this size: at once if it is already longer, keeping that much. */
  set maxBytes(bytes: number) {
    this.limit = bytes;
    if (this.bytes >= bytes) this.stop();
  }

  /** Ends the recording and keeps its audio. */
  stop(): void {
    if (this.ending) return;
    this.ending = 'stop';
    this.terminate?.();
  }

  /** Ends the recording and drops its audio, also while a `stop` is still under way. */
  cancel(): void {
    const stopping = Boolean(this.ending);
    this.ending = 'cancel';
    if (!stopping) this.terminate?.();
  }

  private async record(commands: readonly RecorderCommand[]): Promise<Buffer | null> {
    const timeout = setTimeout(() => this.stop(), VOICE_MAX_DURATION_MS);
    const failures: string[] = [];
    try {
      for (const command of commands) {
        const failure = await this.run(command);
        if (this.ending || this.bytes > 0) break;
        if (failure) failures.push(failure);
      }
    } finally {
      clearTimeout(timeout);
    }
    if (this.ending === 'cancel') return null;
    if (this.bytes > 0) return Buffer.concat(this.chunks).subarray(0, this.limit);
    if (this.ending) throw new VoiceRecorderError('No audio was captured. Speak, then stop.');
    throw openFailure(failures);
  }

  private accept(chunk: Buffer): void {
    if (this.ending === 'cancel' || this.bytes >= this.limit) return;
    const kept = chunk.subarray(0, this.limit - this.bytes);
    this.chunks.push(kept);
    this.bytes += kept.length;
    this.onAudio(kept);
    if (this.bytes >= this.limit) this.stop();
  }

  /** Runs one recorder until it is reaped. Returns why it failed, or null if it is not installed. */
  private async run({ bin, args }: RecorderCommand): Promise<string | null> {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let spawnError: NodeJS.ErrnoException | undefined;
    let stderr = '';
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => child.kill('SIGKILL');
    process.once('exit', kill);
    this.terminate = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(kill, EXIT_GRACE_MS);
    };
    child.stdout.on('data', (chunk: Buffer) => this.accept(chunk));
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS);
    });
    try {
      await new Promise<void>((resolve) => {
        child.once('error', (error) => {
          spawnError = error;
          if (child.pid === undefined) resolve(); // Never started, so there is nothing to reap.
        });
        child.once('close', () => resolve());
      });
    } finally {
      clearTimeout(killTimer);
      process.off('exit', kill);
      this.terminate = undefined;
    }
    if (spawnError?.code === 'ENOENT') return null;
    const reason = spawnError?.message ?? stderr.trim().split('\n').at(-1);
    return `${bin}: ${reason || 'ended without audio'}`;
  }
}
