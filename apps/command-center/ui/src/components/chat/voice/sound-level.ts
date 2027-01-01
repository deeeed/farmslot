// How loud an open microphone is now, and whether it hears anything at all.

export const SAMPLE_MS = 100;
/** Holds more sound than passes between two samples, so none is missed. */
const FFT_SIZE = 8192;
/** Of a full scale of 1. Speech is far above the first; a muted or idle virtual input is under the second. */
export const HEARD_PEAK = 0.01;
export const FLAT_PEAK = 0.001;
const QUIET_AFTER_MS = 2_500;

export type SoundSignal = 'waiting' | 'heard' | 'faint' | 'flat';

export interface SoundSample {
  /** From 0 to 1 at full scale. */
  peak: number;
  signal: SoundSignal;
}

/** Calls `onSample` every `SAMPLE_MS` until the returned function is called, which frees the audio. */
export function listenToStream(
  stream: MediaStream,
  onSample: (sample: SoundSample) => void,
): () => void {
  const context = new AudioContext();
  let analyser: AnalyserNode;
  try {
    analyser = new AnalyserNode(context, { fftSize: FFT_SIZE });
    context.createMediaStreamSource(stream).connect(analyser);
  } catch (cause) {
    void context.close();
    throw cause;
  }
  const samples = new Float32Array(analyser.fftSize);
  let signal: SoundSignal = 'waiting';
  let heardAt = performance.now();
  let faintAt = heardAt;
  const timer = setInterval(() => {
    const now = performance.now();
    if (context.state !== 'running') {
      // It hears nothing now, which is not silence.
      heardAt = faintAt = now;
      signal = 'waiting';
      return onSample({ peak: 0, signal });
    }
    analyser.getFloatTimeDomainData(samples);
    const peak = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    if (peak >= HEARD_PEAK) heardAt = now;
    if (peak >= FLAT_PEAK) faintAt = now;
    if (heardAt === now) signal = 'heard';
    else if (now - heardAt >= QUIET_AFTER_MS)
      signal = now - faintAt >= QUIET_AFTER_MS ? 'flat' : 'faint';
    onSample({ peak, signal });
  }, SAMPLE_MS);
  return () => {
    clearInterval(timer);
    void context.close();
  };
}
