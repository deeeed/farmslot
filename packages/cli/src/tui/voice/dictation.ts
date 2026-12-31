// dictation.ts — one dictation at a time in the chat composer: record, transcribe, insert.
import {
  type Component,
  type Editor,
  Key,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

import type { GatewayVoiceSttCapability } from '@farmslot/protocol';
import type { VoiceTranscriptionContext } from '@farmslot/protocol/voice';

import { sanitizeTerminalText } from '../../commands/chat-model.js';
import { ansi } from '../chat-pi-tui-components.js';

import { encodeWav, FLAT_SILENCE_MS, maxPcmBytes, pcmDurationMs, PcmMeter } from './pcm.js';
import { type RecorderCommand, recorderCommands, VoiceRecorder } from './recorder.js';
import type { VoiceUpload, VoiceUploadProgress } from './transcriber.js';

export interface VoiceDictationHost {
  /** Overrides the recorders of this system. */
  recorders?: readonly RecorderCommand[];
  upload: VoiceUpload;
  /** What the gateway says of its speech-to-text; nothing from one that predates it. */
  capability: () => Promise<GatewayVoiceSttCapability | undefined>;
  /** Names the speaker is likely to say, read when a recording starts. */
  context: () => VoiceTranscriptionContext;
  insert: (transcript: string) => void;
  notify: (message: string) => void;
  /** Whether the pane is too short to show what `notify` is given. */
  compact: () => boolean;
  /** The bar changed. */
  refresh: () => void;
}

interface Dictation {
  recorder: VoiceRecorder;
  meter: PcmMeter;
  upload: AbortController;
  /** No audio at all has arrived, as while macOS asks for permission. */
  stalled: boolean;
  /** Set from the end of the recording on. */
  transcribing?: VoiceUploadProgress;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function clock(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Adds a transcript at the cursor, apart from the words of the draft around it. */
export function insertTranscript(editor: Editor, transcript: string): void {
  const { line, col } = editor.getCursor();
  const text = editor.getLines()[line] ?? '';
  const gap = (neighbour: string | undefined) => (neighbour && /\S/.test(neighbour) ? ' ' : '');
  editor.insertTextAtCursor(
    `${gap(text[col - 1])}${sanitizeTerminalText(transcript)}${gap(text[col])}`,
  );
}

/** Rows a problem may take in a compact pane. */
const PROBLEM_ROWS = 3;

/** The dictation of a chat and, as a component, its bar, which takes no rows while idle. */
export class VoiceDictation implements Component {
  private current: Dictation | undefined;
  /** Why the last dictation failed, until the next key. */
  private problem = '';
  /** Cancelled recordings stay here until their process is gone. */
  private readonly recorders = new Set<VoiceRecorder>();

  constructor(private readonly host: VoiceDictationHost) {}

  /** Starts a recording, or stops it and transcribes. */
  toggle(): void {
    if (!this.current) void this.dictate();
    else if (!this.current.transcribing) this.stop(this.current);
  }

  /** Takes the keys of a dictation. Everything else still edits the draft. */
  handleKey(data: string): boolean {
    this.problem = '';
    if (matchesKey(data, Key.alt('v'))) {
      this.toggle();
      return true;
    }
    if (!this.current) return false;
    if (matchesKey(data, Key.escape)) {
      this.cancel();
      this.host.notify('dictation cancelled');
      return true;
    }
    // Enter never sends while text is still to come: the draft would go without it.
    if (!matchesKey(data, Key.enter)) return false;
    if (!this.current.transcribing) this.stop(this.current);
    return true;
  }

  cancel(): void {
    this.current?.recorder.cancel();
    this.current?.upload.abort();
    this.current = undefined;
  }

  /** Cancels, and resolves once no recorder process is left. */
  async dispose(): Promise<void> {
    this.cancel();
    await Promise.allSettled([...this.recorders].map(({ finished }) => finished));
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.problem && this.host.compact())
      return wrapTextWithAnsi(ansi.yellow(this.problem), width).slice(0, PROBLEM_ROWS);
    const line = this.bar();
    return line ? [truncateToWidth(` ${line}`, width)] : [];
  }

  private bar(): string {
    if (!this.current) return '';
    const { meter, recorder, stalled, transcribing } = this.current;
    if (transcribing) {
      const { elapsedMs, text } = transcribing;
      const heard = text ? ` ${sanitizeTerminalText(text).replace(/\s+/g, ' ')}` : '';
      const spent = elapsedMs === undefined ? '' : ` ${clock(elapsedMs)}`;
      return `${ansi.boldCyan(`Transcribing…${spent}`)}${ansi.dim(`${heard} · Esc cancel`)}`;
    }
    const color = meter.clipping ? ansi.red : ansi.green;
    const status = `${ansi.boldRed('● REC')} ${clock(meter.elapsedMs)} / ${clock(pcmDurationMs(recorder.maxBytes))} ${color(meter.blocks)}`;
    return meter.flat || stalled
      ? `${status} ${ansi.boldYellow('no signal — check default mic')}${ansi.dim(' · Esc cancel')}`
      : `${status}${ansi.dim(' · Enter or Alt+V stop · Esc cancel')}`;
  }

  private fail(problem: string): void {
    this.cancel();
    // It may quote the gateway or a recorder's stderr.
    this.problem = sanitizeTerminalText(problem);
    this.host.notify(this.problem);
  }

  private stop(dictation: Dictation): void {
    dictation.transcribing = {};
    dictation.recorder.stop();
    this.host.refresh();
  }

  /** Learns the size limit, and that voice is off, while the operator already speaks. */
  private async checkGateway(dictation: Dictation): Promise<void> {
    let capability: GatewayVoiceSttCapability | undefined;
    try {
      capability = await this.host.capability();
    } catch {
      return; // The default limit stands, and the upload reports what is wrong with the gateway.
    }
    if (!capability || this.current !== dictation) return;
    if (!capability.enabled) {
      this.fail(
        'Voice dictation is off on this gateway. Check FARMSLOT_VOICE_STT_ENABLED=1 and the other FARMSLOT_VOICE_STT_* settings there.',
      );
      return;
    }
    dictation.recorder.maxBytes = maxPcmBytes(capability.maxBytes);
    this.host.refresh();
  }

  private async dictate(): Promise<void> {
    const meter = new PcmMeter();
    const recorder = new VoiceRecorder(this.host.recorders ?? recorderCommands(), (chunk) => {
      dictation.stalled = false;
      clearTimeout(stallTimer);
      if (meter.push(chunk) && this.current === dictation) this.host.refresh();
    });
    const dictation: Dictation = { recorder, meter, upload: new AbortController(), stalled: false };
    const stallTimer = setTimeout(() => {
      dictation.stalled = true;
      this.host.refresh();
    }, FLAT_SILENCE_MS);
    const context = this.host.context();
    this.current = dictation;
    this.recorders.add(recorder);
    this.host.notify('');
    void this.checkGateway(dictation);
    try {
      const pcm = await recorder.finished.finally(() => {
        clearTimeout(stallTimer);
        this.recorders.delete(recorder);
      });
      if (!pcm || this.current !== dictation) return;
      dictation.transcribing ??= {};
      this.host.refresh();
      const transcript = await this.host.upload(
        encodeWav(pcm),
        context,
        (progress) => {
          dictation.transcribing = { ...dictation.transcribing, ...progress };
          if (this.current === dictation) this.host.refresh();
        },
        dictation.upload.signal,
      );
      if (this.current !== dictation) return;
      this.current = undefined;
      this.host.insert(transcript);
      this.host.notify('transcript added: review it, then press Enter to send');
    } catch (error) {
      // After a cancel the aborted upload rejects, which is what the operator asked for.
      if (this.current !== dictation) return;
      this.fail(errorMessage(error));
    }
  }
}
