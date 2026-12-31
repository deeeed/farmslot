import {
  applyVoiceGlossary,
  VOICE_RETRY_DELAYS_MS,
  type VoiceTranscriber,
  type VoiceTranscriptionProgress,
} from '@farmslot/protocol/voice';

import type { VoiceClip, VoiceClipOwner, VoiceClipRecord } from './voice-clip.js';
import type { VoiceClipRecords } from './voice-clip-records.js';
import type { VoiceEngineId } from './voice-engine.js';

const INTERRUPTED = 'Interrupted when the page closed. Your recording is safe.';
const DRAFT_UNSAVED =
  'This browser could not save the text in your draft. Free some browser storage, or add it and send it before you leave.';
export const CHOSE_ON_DEVICE =
  'Not sent to the gateway, because On device is chosen. Transcribe it locally.';

export interface VoiceClipStoreDeps {
  records: VoiceClipRecords;
  gateway: VoiceTranscriber<Blob>;
  /** Rejects when its model is not downloaded. */
  local: VoiceTranscriber<Blob>;
  downloadModel: (onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<void>;
  /** The gateway and person signed in now; undefined while there is none. */
  account: () => string | undefined;
  /** False where the user chose to keep their voice on this device. */
  gatewayAllowed: () => boolean;
  /** Rejects when `signal` aborts. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  createId: () => string;
  now: () => number;
  warn: (message: string, cause: unknown) => void;
}

export interface NewVoiceClip extends VoiceClipOwner {
  audio: Blob;
  durationMs: number;
  microphone?: string;
  context: VoiceClip['context'];
  engine: VoiceEngineId;
  /** The engine as it was made ready before the recording, for the first attempt. */
  transcribe?: VoiceTranscriber<Blob>;
  /** Why the recording ended without the user asking: it then waits for their choice. */
  interruption?: string;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

const isRetryable = (cause: unknown) =>
  cause instanceof Error && 'retryable' in cause && cause.retryable === true;

/**
 * Owns every recording from the moment it stops until its text is in a composer or the user
 * discards it. It lives outside the views, so leaving a conversation neither stops nor loses one.
 */
export class VoiceClipStore {
  private clips: readonly VoiceClip[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly running = new Map<string, AbortController>();
  /** Writes run one after another, so a late one never revives a deleted clip. */
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly deps: VoiceClipStoreDeps) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get snapshot(): readonly VoiceClip[] {
    return this.clips;
  }

  get(id: string): VoiceClip | undefined {
    return this.clips.find((clip) => clip.id === id);
  }

  /**
   * Reads what other pages left for one composer, and what an open one leaves until `signal`
   * aborts. Nothing is sent until the user asks for it.
   */
  async restore(scope: string, signal: AbortSignal): Promise<void> {
    try {
      const show = (records: readonly VoiceClipRecord[]) => this.showRecords(records);
      show(await this.deps.records.load(scope, (record) => show([record]), signal));
    } catch (cause) {
      this.deps.warn('[voice] Could not read saved recordings:', cause);
    }
  }

  /** Shows the recording at once, saves it and starts to transcribe it. */
  add({ transcribe, interruption, ...recording }: NewVoiceClip): string {
    const id = this.deps.createId();
    this.publish([
      ...this.clips,
      {
        ...recording,
        id,
        createdAt: this.deps.now(),
        transcript: null,
        partial: '',
        progress: null,
        stage: interruption ? 'failed' : 'transcribing',
        error: interruption ?? null,
        unsaved: false,
        addUnsaved: false,
      },
    ]);
    void this.save(id);
    if (!interruption) void this.transcribe(id, recording.engine, { transcribe });
    return id;
  }

  /** Failed, and without a text that only waits for its draft. */
  private canTranscribe(id: string): boolean {
    const clip = this.get(id);
    return clip?.stage === 'failed' && !clip.transcript;
  }

  retryGateway(id: string): void {
    if (this.canTranscribe(id)) void this.transcribe(id, 'gateway');
  }

  /** Downloads the model first when `download` is set. */
  transcribeLocally(id: string, { download = false } = {}): void {
    if (this.canTranscribe(id)) void this.transcribe(id, 'local', { download });
  }

  discard(id: string): void {
    this.drop((clip) => clip.id === id);
  }

  /** All of one composer's at once, so no text of its is delivered between two of them. */
  discardScope(scope: string): void {
    this.drop((clip) => clip.scope === scope);
  }

  private drop(unwanted: (clip: VoiceClip) => boolean): void {
    const dropped = this.clips.filter(unwanted);
    if (!dropped.length) return;
    for (const { id } of dropped) {
      this.running.get(id)?.abort();
      this.running.delete(id);
    }
    this.publish(this.clips.filter((clip) => !dropped.includes(clip)));
    for (const { id } of dropped) this.forget(id);
  }

  private forget(id: string): void {
    void this.write(() => this.deps.records.remove(id)).catch((cause: unknown) =>
      this.deps.warn('[voice] Could not delete a finished recording:', cause),
    );
  }

  /**
   * Gives the texts that are ready for one composer to `put`, oldest first, so they join in the
   * order they were spoken. `put` returns whether it took the text, which it does only when the
   * draft is saved or the user added it `unsaved`. Only then is a recording deleted.
   */
  deliver(scope: string, put: (text: string, unsaved: boolean) => boolean): void {
    const waiting = this.clips.filter((clip) => clip.scope === scope && clip.stage !== 'failed');
    const unfinished = waiting.findIndex((clip) => clip.stage !== 'ready');
    const ready = unfinished < 0 ? waiting : waiting.slice(0, unfinished);
    if (!ready.length) return;
    // All taken at once, before a listener hears of it and asks for the same texts again.
    this.publish(this.clips.filter((clip) => !ready.includes(clip)));
    const refused = ready.filter((clip) => !put(clip.transcript ?? '', clip.addUnsaved));
    for (const clip of ready) if (!refused.includes(clip)) this.forget(clip.id);
    this.show(refused.map((clip) => ({ ...clip, stage: 'failed', error: DRAFT_UNSAVED })));
  }

  /** The user takes a text whose draft this browser cannot save. */
  addUnsaved(id: string): void {
    if (this.get(id)?.transcript) this.patch(id, { stage: 'ready', addUnsaved: true });
  }

  /** On device was chosen: nothing that is not sent yet may go to the gateway. */
  stopUploads(): void {
    for (const clip of this.clips) {
      if (clip.engine !== 'gateway' || !this.running.has(clip.id)) continue;
      this.running.get(clip.id)?.abort();
      this.running.delete(clip.id);
      this.fail(clip.id, CHOSE_ON_DEVICE);
    }
  }

  /** Resolves once the writes started so far are done. */
  settled(): Promise<void> {
    return this.writes;
  }

  private showRecords(records: readonly VoiceClipRecord[]): void {
    this.show(
      records.map((record) => ({
        ...record,
        engine: 'gateway',
        partial: '',
        progress: null,
        stage: record.transcript ? 'ready' : 'failed',
        error: record.error ?? INTERRUPTED,
        unsaved: false,
        addUnsaved: false,
      })),
    );
  }

  private show(clips: readonly VoiceClip[]): void {
    const added = clips.filter(({ id }) => !this.get(id));
    if (!added.length) return;
    this.publish([...added, ...this.clips].sort((a, b) => a.createdAt - b.createdAt));
  }

  private async transcribe(
    id: string,
    engine: VoiceEngineId,
    options: { transcribe?: VoiceTranscriber<Blob>; download?: boolean } = {},
  ): Promise<void> {
    const clip = this.get(id);
    if (!clip || this.running.has(id)) return;
    const abort = new AbortController();
    const { signal } = abort;
    this.running.set(id, abort);
    this.patch(id, {
      engine,
      stage: engine === 'gateway' ? 'uploading' : 'transcribing',
      error: null,
      partial: '',
      progress: null,
    });
    try {
      const run = options.transcribe ?? this.deps[engine];
      let text: string;
      if (engine === 'gateway') text = await this.runOnGateway(clip, run, signal);
      else {
        if (options.download) await this.download(id, signal);
        ({ text } = await run(clip.audio, clip.context, this.progressOf(id, signal), signal));
      }
      if (signal.aborted) return;
      const transcript = applyVoiceGlossary(text, clip.context).trim();
      if (!transcript) throw new Error('No speech detected.');
      this.running.delete(id);
      this.patch(id, { stage: 'ready', transcript, partial: '' });
      await this.save(id);
    } catch (cause) {
      if (signal.aborted) return;
      this.running.delete(id);
      this.fail(id, messageOf(cause));
    }
  }

  private async runOnGateway(
    { id, audio, context, account }: VoiceClip,
    run: VoiceTranscriber<Blob>,
    signal: AbortSignal,
  ): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      // Checked for every attempt: the choice or the sign-in can change while it waits.
      if (!this.deps.gatewayAllowed()) throw new Error(CHOSE_ON_DEVICE);
      const signedIn = this.deps.account();
      if (signedIn && signedIn !== account)
        throw new Error(
          'This was recorded for another gateway or sign-in. Go back to it to retry.',
        );
      try {
        if (!signedIn)
          throw Object.assign(new Error('Not signed in to the gateway.'), { retryable: true });
        return (await run(audio, context, this.progressOf(id, signal), signal)).text;
      } catch (cause) {
        const delay = VOICE_RETRY_DELAYS_MS[attempt];
        if (signal.aborted || delay === undefined || !isRetryable(cause)) throw cause;
        this.patch(id, { stage: 'retrying', partial: '', progress: null });
        await this.deps.wait(delay, signal);
        this.patch(id, { stage: 'uploading' });
      }
    }
  }

  private async download(id: string, signal: AbortSignal): Promise<void> {
    this.patch(id, { stage: 'downloading' });
    await this.deps.downloadModel((progress) => {
      if (!signal.aborted) this.patch(id, { progress });
    }, signal);
    if (!signal.aborted) this.patch(id, { stage: 'transcribing', progress: null });
  }

  private progressOf(id: string, signal: AbortSignal) {
    return (progress: VoiceTranscriptionProgress): void => {
      if (signal.aborted) return;
      if (progress.stage === 'uploading')
        this.patch(id, { stage: 'uploading', progress: progress.fraction });
      else
        this.patch(id, {
          stage: 'transcribing',
          progress: null,
          ...(progress.text ? { partial: progress.text } : {}),
        });
    };
  }

  private fail(id: string, error: string): void {
    this.patch(id, { stage: 'failed', error, partial: '', progress: null });
    void this.save(id);
  }

  private patch(id: string, change: Partial<VoiceClip>): void {
    if (!this.get(id)) return;
    this.publish(this.clips.map((clip) => (clip.id === id ? { ...clip, ...change } : clip)));
  }

  private publish(clips: readonly VoiceClip[]): void {
    this.clips = clips;
    for (const listener of [...this.listeners]) listener();
  }

  private async save(id: string): Promise<void> {
    try {
      await this.write(async () => {
        const clip = this.get(id);
        if (!clip) return;
        const { audio, scope, account, durationMs, createdAt, microphone } = clip;
        const { context, transcript, error } = clip;
        const record: VoiceClipRecord = {
          ...{ id, scope, account, audio, durationMs, createdAt, microphone },
          ...{ context, transcript, error },
        };
        await this.deps.records.save(record);
      });
      if (this.get(id)?.unsaved) this.patch(id, { unsaved: false });
    } catch (cause) {
      this.deps.warn('[voice] Could not save a recording in this browser:', cause);
      this.patch(id, { unsaved: true });
    }
  }

  private write(work: () => Promise<void>): Promise<void> {
    const next = this.writes.then(work);
    // The caller gets the failure; the next write runs either way.
    this.writes = Promise.allSettled([next]).then(() => undefined);
    return next;
  }
}
