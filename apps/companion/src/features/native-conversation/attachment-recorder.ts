import { stopAndDeleteRecording } from '../../lib/native-attachments';

import type { ActiveMic } from './active-mic';

export interface AttachmentRecorderDeps {
  mic: ActiveMic;
  start: () => Promise<unknown>;
  stop: () => Promise<{ fileUri?: string } | null | undefined>;
  deleteFile: (fileUri: string) => Promise<void>;
  onRecording: (recording: boolean) => void;
}

/**
 * Records one audio attachment. Whoever takes the microphone waits until the native recorder has
 * finished opening or closing, so its late cleanup cannot stop the recording that follows.
 */
export class AttachmentRecorder {
  recording = false;
  private turn = 0;
  /** The last native call. Never rejects. */
  private work: Promise<void> = Promise.resolve();
  private readonly holder = { yieldMic: () => this.discard() };

  constructor(private readonly deps: AttachmentRecorderDeps) {}

  /** False when it was discarded, or `allowed` said no, before it recorded. */
  async start(allowed: () => Promise<boolean>): Promise<boolean> {
    this.turn += 1;
    const turn = this.turn;
    await this.deps.mic.take(this.holder);
    await this.work;
    if (turn !== this.turn || !(await allowed()) || turn !== this.turn) return false;
    const opening = this.deps.start();
    this.work = opening.then(
      () => this.setRecording(true),
      () => undefined,
    );
    await opening;
    return turn === this.turn;
  }

  /** Ends the recording and returns its file. */
  async finish(): Promise<string | undefined> {
    this.setRecording(false);
    const closing = this.deps.stop();
    this.work = closing.then(
      () => undefined,
      () => undefined,
    );
    return (await closing)?.fileUri;
  }

  /** Drops the recording. Resolves once the native recorder is closed. */
  discard(): Promise<void> {
    this.turn += 1;
    this.work = this.work
      .then(() => this.drop())
      .then(
        () => undefined,
        // The recorder may have stopped by itself when the sheet closed.
        () => undefined,
      );
    return this.work;
  }

  private async drop(): Promise<void> {
    if (!this.recording) return;
    this.setRecording(false);
    await stopAndDeleteRecording({ stopRecording: this.deps.stop }, this.deps.deleteFile);
  }

  private setRecording(recording: boolean): void {
    this.recording = recording;
    this.deps.onRecording(recording);
  }
}
