// What the microphone hears while it records, as bars that move left. Loaded with the first
// recording, by native-session-view-voice-effects.ts.
import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import { colors } from '../../../styles/theme-tokens.js';

import { FLAT_PEAK, listenToStream, SAMPLE_MS } from './sound-level.js';
import type { MediaStreamLike } from './voice-recorder.js';

/** The peak that fills the height: `SPEECH_AMPLITUDE_RANGE` of the Companion's recording widget. */
const SPEECH_PEAK = 0.2;
const BAR_WIDTH = 3;
const BAR_PITCH = 4;
const BASELINE_HEIGHT = 2;

/** From 0 to 1, on the square-root scale the Companion draws speech with. */
export const speechLevel = (peak: number): number =>
  Math.sqrt(Math.min(1, Math.max(0, peak / SPEECH_PEAK)));

const STYLES = html`<style>
  voice-waveform canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    color: ${colors.accentHover};
  }
  voice-waveform span {
    position: relative;
    padding: 0 8px;
    background: ${colors.bgSurface};
    color: ${colors.statusWarn};
    white-space: nowrap;
  }
</style>`;

@customElement('voice-waveform')
export class VoiceWaveform extends LitElement {
  @property({ attribute: false }) stream: MediaStreamLike | null = null;
  @state() private silent = false;
  @query('canvas') private canvas!: HTMLCanvasElement;
  /** The newest last. */
  private peaks: number[] = [];
  private sampledAt = 0;
  private frame = 0;
  private stopListening?: () => void;
  private readonly reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  // Light DOM: voice-styles.ts keeps its room in the bar before this file is loaded.
  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stop();
  }

  protected override updated(changed: PropertyValues<this>): void {
    if (!changed.has('stream')) return;
    this.stop();
    const { stream } = this;
    if (!this.isConnected || !(stream instanceof MediaStream)) return;
    this.stopListening = listenToStream(stream, ({ peak, signal }) => {
      this.peaks.push(peak);
      if (this.peaks.length * BAR_PITCH > this.clientWidth + BAR_PITCH) this.peaks.shift();
      this.sampledAt = performance.now();
      this.silent = signal === 'flat';
    });
    this.draw();
  }

  private stop(): void {
    cancelAnimationFrame(this.frame);
    this.stopListening?.();
    this.stopListening = undefined;
    this.peaks = [];
    this.silent = false;
  }

  private readonly draw = (): void => {
    this.frame = requestAnimationFrame(this.draw);
    const { canvas } = this;
    const context = canvas.getContext('2d');
    if (!context) return;
    const { clientWidth: width, clientHeight: height } = canvas;
    const scale = devicePixelRatio;
    const [pixelWidth, pixelHeight] = [Math.round(width * scale), Math.round(height * scale)];
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.fillStyle = getComputedStyle(canvas).color;
    context.fillRect(0, (height - BASELINE_HEIGHT) / 2, width, BASELINE_HEIGHT);
    if (this.reducedMotion.matches) {
      // One level that stays in its place, as the meter in Settings.
      const level = speechLevel(this.peaks.at(-1) ?? 0);
      context.fillRect(0, height / 2 - 2, width * level, 4);
      return;
    }
    // Between two samples the bars move on by one place, so they never jump.
    const moved = Math.min(1, (performance.now() - this.sampledAt) / SAMPLE_MS) * BAR_PITCH;
    const newest = this.peaks.length - 1;
    this.peaks.forEach((peak, index) => {
      if (peak < FLAT_PEAK) return;
      const bar = Math.max(BASELINE_HEIGHT, speechLevel(peak) * height);
      const x = width - moved - (newest - index) * BAR_PITCH;
      context.fillRect(x, (height - bar) / 2, BAR_WIDTH, bar);
    });
  };

  protected override render() {
    return html`${STYLES}<canvas aria-hidden="true" data-testid="native-voice-waveform"></canvas>
      ${this.silent ? html`<span data-testid="native-voice-silent">No sound heard</span>` : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'voice-waveform': VoiceWaveform;
  }
}
