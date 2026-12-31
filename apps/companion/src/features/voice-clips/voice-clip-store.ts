import {
  applyVoiceGlossary,
  VOICE_RETRY_DELAYS_MS,
  type VoiceTranscriber,
  type VoiceTranscription,
  type VoiceTranscriptionContext,
  type VoiceTranscriptionProgress,
} from '@farmslot/protocol/voice';

import {
  type VoiceClip,
  type VoiceClipEngine,
  type VoiceClipHeldDraft,
  type VoiceClipIntent,
  voiceClipOwnedBy,
  type VoiceClipOwner,
} from './voice-clip';

const RECORDING_MESSAGE = 'The app closed while this was recorded.';
const INTERRUPTED_MESSAGE = 'Interrupted when the app closed. Your recording is safe.';
const UNSENT_MESSAGE = 'Transcribed, but not sent before the app closed.';
const MISSING_FILE_MESSAGE = 'The recording file is missing from this device.';

export interface VoiceClipTranscription extends VoiceTranscription {
  status: 'transcript_ready' | 'model_unavailable' | 'error';
  message: string;
  /** The gateway was unreachable or restarting, so the same request may work in a moment. */
  retryable?: boolean;
}

export interface VoiceClipRecords {
  /** `damaged`: records that name a recording but cannot be read any more. */
  load(): Promise<{ clips: VoiceClip[]; damaged: number }>;
  save(clip: VoiceClip): Promise<void>;
  /** Deletes the record alone. */
  removeRecord(id: string): Promise<void>;
  /** Deletes the recording and its record. */
  remove(clip: VoiceClip): Promise<void>;
  /** Where the recording is now: the app's directory moves with an update. */
  locate(clip: VoiceClip): Promise<string | null>;
}

export interface VoiceClipStoreDeps {
  records: VoiceClipRecords;
  transcribeOnGateway: VoiceTranscriber<VoiceClip, VoiceClipTranscription>;
  /** The clip's `modelId` null: the model selected now. */
  transcribeOnDevice: VoiceTranscriber<VoiceClip, VoiceClipTranscription>;
  downloadModel: (onProgress: (progress: number | null) => void) => Promise<void>;
  /** Rejects when `signal` aborts. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  createId: () => string;
  now: () => number;
  warn: (message: string, cause: unknown) => void;
}

/** A recording about to start. `id` is its file name without the extension. */
export type VoiceClipClaim = Pick<
  NewVoiceClip,
  'owner' | 'engine' | 'modelId' | 'field' | 'fileUri'
> & { id: string; context?: VoiceTranscriptionContext };

export interface NewVoiceClip {
  /** The claim this recording was started with. */
  id?: string;
  owner: VoiceClipOwner;
  intent: VoiceClipIntent;
  engine: VoiceClipEngine;
  modelId: string | null;
  fileUri: string;
  mimeType: string;
  durationMs: number;
  field?: string;
  held?: VoiceClipHeldDraft | null;
  /** Why recording ended without the user asking: the clip then waits for their choice. */
  interruption?: string;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The file name without its extension, which a claim does not know yet. */
const fileStem = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '');

/**
 * Owns every recording from the moment it stops until its text is delivered or the user discards
 * it. It lives outside the screens, so leaving a conversation neither stops nor loses a clip.
 */
export class VoiceClipStore {
  private clips: readonly VoiceClip[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly running = new Map<string, AbortController>();
  /** Record writes, one after another per clip, so a late one never revives a deleted clip. */
  private readonly writes = new Map<string, Promise<void>>();
  private restoring: Promise<void> | null = null;
  private damagedRecords = 0;
  /** Recordings that are running or being saved. */
  private readonly claims = new Map<
    string,
    Pick<VoiceClipClaim, 'owner' | 'field' | 'context'> & { forgotten?: boolean }
  >();

  constructor(private readonly deps: VoiceClipStoreDeps) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly getSnapshot = (): readonly VoiceClip[] => this.clips;

  get(id: string): VoiceClip | undefined {
    return this.clips.find((clip) => clip.id === id);
  }

  /** Reads the clips an earlier launch left. Repeated calls share one read; a failed one retries. */
  restore(): Promise<void> {
    this.restoring ??= this.readRecords().catch((cause) => {
      this.restoring = null;
      throw cause;
    });
    return this.restoring;
  }

  /**
   * Whether a file in the recordings directory must be kept. With a damaged record, any file may be
   * the one it named, so all of them are.
   */
  ownsFile(name: string): boolean {
    if (this.damagedRecords > 0) return true;
    const stem = fileStem(name);
    return this.claims.has(stem) || this.clips.some((clip) => fileStem(clip.fileUri) === stem);
  }

  /**
   * Records whose recording this will be, before the microphone opens. If the app dies before `add`,
   * the next launch finds the file by it. Rejects when it cannot be written: do not record then.
   */
  async claim({ id, owner, field, context, ...recording }: VoiceClipClaim): Promise<void> {
    this.claims.set(id, { owner, field, context });
    const clip = this.newClip(id, { owner, field, ...recording, mimeType: '', durationMs: 0 });
    try {
      await this.enqueueWrite(id, () =>
        this.deps.records.save({ ...clip, intent: 'draft', stage: 'recording' }),
      );
    } catch (cause) {
      this.claims.delete(id);
      throw cause;
    }
  }

  /** The recording never started, or the user cancelled it. */
  async dropClaim(id: string): Promise<void> {
    if (!this.claims.delete(id)) return;
    await this.enqueueWrite(id, () => this.deps.records.removeRecord(id)).catch((cause) =>
      this.deps.warn('[voice-clips] Could not drop a cancelled recording’s claim:', cause),
    );
  }

  /** Shows the clip at once, writes its record, then starts transcribing. */
  async add(input: NewVoiceClip): Promise<string> {
    const id = input.id ?? this.deps.createId();
    const clip = this.newClip(id, input);
    const forgotten = this.claims.get(id)?.forgotten;
    this.claims.delete(id);
    if (forgotten) {
      this.remove(clip);
      return id;
    }
    this.publish([...this.clips, clip]);
    await this.save(id);
    if (!input.interruption) void this.transcribe(id, clip.engine, clip.modelId);
    return id;
  }

  /** Sends a transcribed clip again, or uploads one that is not. */
  retry(id: string): void {
    const clip = this.get(id);
    if (clip?.stage !== 'failed') return;
    if (clip.transcript !== null) this.patch(id, { stage: 'ready', error: null });
    else void this.transcribe(id, 'gateway', null);
  }

  /** Uses the on-device model selected now, downloading it first when `download` is set. */
  transcribeLocally(id: string, options: { download?: boolean } = {}): void {
    const clip = this.get(id);
    if (clip?.stage !== 'failed' || clip.transcript !== null) return;
    void this.transcribe(id, 'device', null, options.download);
  }

  /** Deletes the clip and its recording. Returns it, so its held draft can go back. */
  discard(id: string): VoiceClip | undefined {
    const clip = this.get(id);
    // A message on its way out can no longer be taken back.
    if (!clip || clip.stage === 'sending') return undefined;
    this.remove(clip);
    return clip;
  }

  /**
   * Deletes what this owner dictated into a field whose draft was dropped, also a recording that is
   * still running or being saved. What they dictate into the field after this is kept.
   */
  forgetField(owner: VoiceClipOwner, field: string): void {
    for (const claim of this.claims.values())
      if (claim.field === field && voiceClipOwnedBy(claim.owner, owner)) claim.forgotten = true;
    for (const clip of this.clips)
      if (clip.field === field && voiceClipOwnedBy(clip, owner)) this.discard(clip.id);
  }

  /** Claims a transcribed clip, so that two mounted views of one conversation send it once. */
  beginDelivery(id: string, outboxKey?: string): boolean {
    const clip = this.get(id);
    if (clip?.stage !== 'ready') return false;
    this.patch(id, { stage: 'sending', error: null });
    if (outboxKey !== undefined && !clip.outboxKeys.includes(outboxKey)) {
      this.patch(id, { outboxKeys: [...clip.outboxKeys, outboxKey] });
      void this.save(id);
    }
    return true;
  }

  /** Call before its text goes into a draft, so that a repeat can tell. */
  noteTextAdded(id: string): void {
    this.patch(id, { textAdded: true });
    void this.save(id);
  }

  /** Nothing went out: whichever view shows the conversation next may take the clip again. */
  releaseDelivery(id: string): void {
    if (this.get(id)?.stage === 'sending') this.patch(id, { stage: 'ready' });
  }

  /**
   * `rejected`: the host settled this command as failed and answers it that way from now on, so
   * the next attempt needs another one.
   */
  failDelivery(id: string, error: string, rejected = false): void {
    if (!this.awaitsDelivery(id)) return;
    this.patch(id, {
      stage: 'failed',
      error,
      ...(rejected ? { commandId: `mobile-voice-${this.deps.createId()}` } : {}),
    });
    void this.save(id);
  }

  /** Went out without an answer from the agent: kept until one is seen. */
  awaitConfirmation(id: string): void {
    if (this.get(id)?.stage === 'sending') this.patch(id, { stage: 'unconfirmed' });
  }

  /** The text reached its conversation: only now is the recording deleted. */
  complete(id: string): void {
    const clip = this.get(id);
    if (clip) this.remove(clip);
  }

  /** Resolves once every record write started so far is done. */
  async settled(): Promise<void> {
    await Promise.all(this.writes.values());
  }

  private newClip(
    id: string,
    {
      owner,
      held,
      field,
      interruption,
      intent,
      ...recording
    }: Omit<NewVoiceClip, 'intent' | 'id'> & Partial<Pick<NewVoiceClip, 'intent' | 'id'>>,
  ): VoiceClip {
    return {
      ...owner,
      ...recording,
      id,
      intent: intent ?? 'draft',
      createdAt: this.deps.now(),
      context: this.claims.get(id)?.context,
      commandId: `mobile-voice-${id}`,
      held: held ?? null,
      field: field ?? null,
      outboxKeys: [],
      textAdded: false,
      stage: interruption
        ? 'failed'
        : recording.engine === 'gateway'
          ? 'uploading'
          : 'transcribing',
      transcript: null,
      error: interruption ?? null,
      modelMissing: false,
      progress: null,
      unsaved: false,
    };
  }

  private awaitsDelivery(id: string): boolean {
    const stage = this.get(id)?.stage;
    return stage === 'sending' || stage === 'unconfirmed';
  }

  private async readRecords(): Promise<void> {
    const { clips: saved, damaged } = await this.deps.records.load();
    this.damagedRecords = damaged;
    const known = new Set(this.clips.map((clip) => clip.id));
    const restored: VoiceClip[] = [];
    for (const clip of saved) {
      if (known.has(clip.id) || this.claims.has(clip.id)) continue;
      const fileUri = await this.deps.records.locate(clip);
      if (clip.stage === 'recording' && !fileUri) {
        // The microphone never opened, or a cancelled file is gone already.
        await this.deps.records.removeRecord(clip.id);
        continue;
      }
      restored.push(restoredClip(clip, fileUri));
    }
    if (!restored.length) return;
    this.publish([...restored, ...this.clips].sort((a, b) => a.createdAt - b.createdAt));
  }

  private async transcribe(
    id: string,
    engine: VoiceClipEngine,
    modelId: string | null,
    download = false,
  ): Promise<void> {
    if (this.running.has(id) || !this.get(id)) return;
    const abort = new AbortController();
    this.running.set(id, abort);
    this.patch(id, {
      engine,
      stage: engine === 'gateway' ? 'uploading' : 'transcribing',
      error: null,
      modelMissing: false,
      progress: null,
    });
    try {
      const result =
        engine === 'gateway'
          ? await this.runOnGateway(id, abort.signal)
          : await this.runOnDevice(id, modelId, download, abort.signal);
      if (abort.signal.aborted) return;
      const transcript = applyVoiceGlossary(result.text, this.get(id)?.context).trim();
      if (result.status === 'transcript_ready' && transcript) {
        this.patch(id, { stage: 'ready', transcript, error: null });
      } else {
        this.patch(id, {
          stage: 'failed',
          error: result.message || 'No speech detected.',
          modelMissing: result.status === 'model_unavailable',
        });
      }
    } catch (cause) {
      if (abort.signal.aborted) return;
      this.patch(id, { stage: 'failed', error: `Transcription failed: ${messageOf(cause)}` });
    } finally {
      this.running.delete(id);
    }
    await this.save(id);
  }

  private async runOnGateway(id: string, signal: AbortSignal): Promise<VoiceClipTranscription> {
    for (let attempt = 0; ; attempt += 1) {
      const clip = this.get(id);
      if (!clip) throw new Error('The recording was discarded.');
      const onProgress = (progress: VoiceTranscriptionProgress) => {
        if (signal.aborted) return;
        if (progress.stage === 'transcribing')
          this.patch(id, { stage: 'transcribing', progress: null });
        else this.patch(id, { stage: 'uploading', progress: progress.fraction });
      };
      const context = clip.context ?? {};
      const result = await this.deps.transcribeOnGateway(clip, context, onProgress, signal);
      const delay = VOICE_RETRY_DELAYS_MS[attempt];
      if (!result.retryable || delay === undefined || signal.aborted) return result;
      this.patch(id, { stage: 'retrying', progress: null });
      await this.deps.wait(delay, signal);
    }
  }

  private async runOnDevice(
    id: string,
    modelId: string | null,
    download: boolean,
    signal: AbortSignal,
  ): Promise<VoiceClipTranscription> {
    if (download) {
      this.patch(id, { stage: 'downloading' });
      await this.deps.downloadModel((progress) => {
        if (!signal.aborted) this.patch(id, { progress });
      });
      if (!signal.aborted) this.patch(id, { stage: 'transcribing', progress: null });
    }
    const clip = this.get(id);
    if (!clip) throw new Error('The recording was discarded.');
    return this.deps.transcribeOnDevice(
      { ...clip, modelId },
      clip.context ?? {},
      undefined,
      signal,
    );
  }

  private patch(id: string, change: Partial<VoiceClip>): void {
    if (!this.get(id)) return;
    this.publish(this.clips.map((clip) => (clip.id === id ? { ...clip, ...change } : clip)));
  }

  private publish(clips: readonly VoiceClip[]): void {
    this.clips = clips;
    for (const listener of this.listeners) listener();
  }

  private remove(clip: VoiceClip): void {
    this.running.get(clip.id)?.abort();
    this.publish(this.clips.filter((item) => item.id !== clip.id));
    void this.enqueueWrite(clip.id, () => this.deps.records.remove(clip)).catch((cause) =>
      this.deps.warn('[voice-clips] Could not delete a finished recording:', cause),
    );
  }

  private async save(id: string): Promise<void> {
    try {
      await this.enqueueWrite(id, async () => {
        const clip = this.get(id);
        if (clip) await this.deps.records.save(clip);
      });
      if (this.get(id)?.unsaved) this.patch(id, { unsaved: false });
    } catch (cause) {
      this.deps.warn('[voice-clips] Could not write a recording’s record:', cause);
      this.patch(id, { unsaved: true });
    }
  }

  private enqueueWrite(id: string, write: () => Promise<void>): Promise<void> {
    const next = (this.writes.get(id) ?? Promise.resolve()).then(write);
    // The caller gets the failure; the next write for this clip runs either way.
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.writes.set(id, settled);
    void settled.then(() => {
      if (this.writes.get(id) === settled) this.writes.delete(id);
    });
    return next;
  }
}

/** A clip read back after a restart. Nothing is sent or uploaded until the user asks for it. */
function restoredClip(clip: VoiceClip, fileUri: string | null): VoiceClip {
  const base = {
    ...clip,
    fileUri: fileUri ?? clip.fileUri,
    progress: null,
    unsaved: false,
  };
  if (clip.transcript !== null) {
    if (clip.intent === 'draft') return { ...base, stage: 'ready', error: null };
    return { ...base, stage: 'failed', error: clip.error ?? UNSENT_MESSAGE };
  }
  if (!fileUri) return { ...base, stage: 'failed', error: MISSING_FILE_MESSAGE };
  const message = clip.stage === 'recording' ? RECORDING_MESSAGE : INTERRUPTED_MESSAGE;
  return { ...base, stage: 'failed', error: clip.error ?? message };
}
