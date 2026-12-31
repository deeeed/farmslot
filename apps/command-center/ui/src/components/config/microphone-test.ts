import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import {
  diagnoseMicrophone,
  readMicrophoneSurroundings,
} from '../chat/voice/microphone-problem.js';
import { voiceClipPlayer } from '../chat/voice/voice-clip-player.js';
import {
  type OpenedMicrophone,
  resolveVoiceCapture,
  stopMediaStream,
} from '../chat/voice/voice-recorder.js';

const STYLES = html`<style>
  microphone-test {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    margin-bottom: 12px;
    font-size: ${fonts.sizeXs};
    color: ${colors.textSecondary};
  }
  microphone-test > p {
    flex-basis: 100%;
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
  /* Keeps room for the longest advice, so what is heard does not move the settings below. */
  microphone-test > p[data-room] {
    display: grid;
  }
  microphone-test > p[data-room]::before {
    content: attr(data-room) / '';
    visibility: hidden;
  }
  microphone-test > p[data-room] > span,
  microphone-test > p[data-room]::before {
    grid-area: 1 / 1;
  }
  microphone-test meter {
    width: 160px;
  }
</style>`;

const SAMPLE_MS = 100;
/** Holds more sound than passes between two samples, so none is missed. */
const FFT_SIZE = 8192;
/** Of a full scale of 1. Speech is far above the first; a muted or idle virtual input is under the second. */
const HEARD_PEAK = 0.01;
const FLAT_PEAK = 0.001;
const QUIET_AFTER_MS = 2_500;
const CLIP_MS = 5_000;
const CLIP_ID = 'microphone-test';

type Signal = 'waiting' | 'heard' | 'faint' | 'flat';

const SIGNAL_TEXT: Record<Signal, string> = {
  waiting: 'Listening. Say something.',
  heard: 'Sound detected. This microphone works.',
  faint: 'Only faint sound. Say something, move closer, or raise the input volume.',
  flat: 'Only silence. The microphone may be muted, or it is a virtual device such as BlackHole, which carries only what another app plays into it. Unmute it or choose another one above.',
};

/** From 0 at -60 dB to 1 at full scale, which follows loudness as it is heard. */
const meterLevel = (peak: number) =>
  peak > 0 ? Math.min(1, Math.max(0, 1 + Math.log10(peak) / 3)) : 0;

interface RunningTest extends OpenedMicrophone<MediaStream> {
  context: AudioContext;
  timer: ReturnType<typeof setInterval>;
}

/** Opens the microphone as dictation does, and shows what it hears. */
@customElement('microphone-test')
export class MicrophoneTest extends LitElement {
  /** The chosen device. Another choice ends the test. */
  @property({ attribute: false }) microphone = '';
  @state() private opening = false;
  @state() private running: RunningTest | null = null;
  @state() private signal: Signal = 'waiting';
  @state() private level = 0;
  @state() private recording = false;
  @state() private clip: Blob | null = null;
  @state() private error = '';
  /** Changes when a test starts or ends, so a microphone that opens late is closed again. */
  private operation = 0;
  private clipTimer?: ReturnType<typeof setTimeout>;
  private stopPlayer?: () => void;

  // Light DOM so the config panel styles apply.
  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.stopPlayer = voiceClipPlayer.subscribe(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stop();
    this.dropClip();
    this.stopPlayer?.();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.get('microphone') === undefined) return;
    this.stop();
    this.dropClip();
    this.error = '';
  }

  private dropClip(): void {
    voiceClipPlayer.stop(CLIP_ID);
    this.clip = null;
  }

  private async start(): Promise<void> {
    this.stop();
    this.dropClip();
    this.error = '';
    this.opening = true;
    const operation = this.operation;
    const isCurrent = () => operation === this.operation;
    let opened: OpenedMicrophone<MediaStream> | null = null;
    try {
      const capture = resolveVoiceCapture();
      const mimeType = capture?.selectMimeType();
      if (!capture || !mimeType) return await this.explain(null, isCurrent);
      opened = await capture.open(mimeType, isCurrent);
      if (opened) this.listen(opened);
    } catch (cause) {
      stopMediaStream(opened?.stream ?? null);
      await this.explain(cause, isCurrent);
    } finally {
      if (isCurrent()) this.opening = false;
    }
  }

  private async explain(cause: unknown, isCurrent: () => boolean): Promise<void> {
    const { message } = diagnoseMicrophone(cause, await readMicrophoneSurroundings());
    if (isCurrent()) this.error = message;
  }

  private listen(opened: OpenedMicrophone<MediaStream>): void {
    const context = new AudioContext();
    let analyser: AnalyserNode;
    try {
      analyser = new AnalyserNode(context, { fftSize: FFT_SIZE });
      context.createMediaStreamSource(opened.stream).connect(analyser);
    } catch (cause) {
      void context.close();
      throw cause;
    }
    const samples = new Float32Array(analyser.fftSize);
    let heardAt = performance.now();
    let faintAt = heardAt;
    const sample = () => {
      const now = performance.now();
      if (context.state !== 'running') {
        // It hears nothing now, which is not silence.
        heardAt = faintAt = now;
        this.level = 0;
        this.signal = 'waiting';
        return;
      }
      analyser.getFloatTimeDomainData(samples);
      const peak = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
      this.level = meterLevel(peak);
      if (peak >= HEARD_PEAK) heardAt = now;
      if (peak >= FLAT_PEAK) faintAt = now;
      if (heardAt === now) this.signal = 'heard';
      else if (now - heardAt >= QUIET_AFTER_MS)
        this.signal = now - faintAt >= QUIET_AFTER_MS ? 'flat' : 'faint';
    };
    for (const track of opened.stream.getTracks())
      track.onended = () => {
        this.stop();
        this.error = 'The microphone went away. Connect it, then test again.';
      };
    this.signal = 'waiting';
    this.running = { ...opened, context, timer: setInterval(sample, SAMPLE_MS) };
  }

  /** Releases the microphone. A clip that is recorded stays playable. */
  private stop(): void {
    this.operation += 1;
    this.opening = false;
    this.recording = false;
    this.level = 0;
    clearTimeout(this.clipTimer);
    const { running } = this;
    if (!running) return;
    this.running = null;
    clearInterval(running.timer);
    running.recorder.ondataavailable = null;
    running.recorder.onstop = null;
    running.recorder.onerror = null;
    for (const track of running.stream.getTracks()) track.onended = null;
    stopMediaStream(running.stream);
    void running.context.close();
  }

  private recordClip(): void {
    const { recorder } = this.running ?? {};
    if (!recorder) return;
    this.dropClip();
    this.error = '';
    const chunks: Blob[] = [];
    recorder.ondataavailable = ({ data }) => chunks.push(data);
    recorder.onerror = ({ error }) => {
      this.error = `Could not record: ${error?.message || 'the recorder failed'}.`;
    };
    recorder.onstop = () => {
      clearTimeout(this.clipTimer);
      this.recording = false;
      const clip = new Blob(chunks, { type: recorder.mimeType });
      if (clip.size > 0) this.clip = clip;
      else this.error ||= 'No audio was recorded. Try again.';
    };
    try {
      recorder.start();
    } catch (cause) {
      this.error = `Could not record: ${cause instanceof Error ? cause.message : String(cause)}`;
      return;
    }
    this.recording = true;
    this.clipTimer = setTimeout(() => recorder.stop(), CLIP_MS);
  }

  private finishClip(): void {
    this.running?.recorder.stop();
  }

  private button(testId: string, label: string, onClick: () => void) {
    return html`<button type="button" class="cp-btn-sm" data-testid=${testId} @click=${onClick}>
      ${label}
    </button>`;
  }

  private renderClip() {
    const { clip } = this;
    if (!clip || this.recording) return nothing;
    const { clipId, playing, error } = voiceClipPlayer.state;
    const loaded = clipId === CLIP_ID;
    return html`${this.button(
      'cc-microphone-test-play',
      loaded && playing ? 'Pause test clip' : 'Play test clip',
      () => voiceClipPlayer.toggle({ id: CLIP_ID, audio: clip }),
    )}
    ${loaded && error ? html`<p role="alert">${error}</p>` : nothing}`;
  }

  private renderRunning({ microphone }: RunningTest) {
    return html`${this.recording
        ? this.button('cc-microphone-test-record', 'Finish test clip', () => this.finishClip())
        : this.button('cc-microphone-test-record', 'Record 5 s test clip', () => this.recordClip())}
      ${this.renderClip()}
      <p data-testid="cc-microphone-test-input">
        Active input: ${microphone || 'not named by this browser'}
      </p>
      <meter
        min="0"
        max="1"
        aria-label="Microphone level"
        data-testid="cc-microphone-test-level"
        .value=${this.level}
      ></meter>
      <p
        role="status"
        data-testid="cc-microphone-test-signal"
        data-signal=${this.signal}
        data-room=${SIGNAL_TEXT.flat}
      >
        <span>${SIGNAL_TEXT[this.signal]}</span>
      </p>`;
  }

  protected override render() {
    const { running, opening } = this;
    return html`${STYLES}
    ${running || opening
      ? this.button('cc-microphone-test', opening ? 'Cancel test' : 'Stop test', () => this.stop())
      : this.button('cc-microphone-test', 'Test microphone', () => void this.start())}
    ${running ? this.renderRunning(running) : this.renderClip()}
    ${this.error
      ? html`<p role="alert" data-testid="cc-microphone-test-error">${this.error}</p>`
      : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'microphone-test': MicrophoneTest;
  }
}
