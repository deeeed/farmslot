import type { DataPoint } from '@siteed/audio-studio';
import { waveformBarsFromAudioStudioDataPoints, type WaveformPoint } from '@siteed/audio-ui';

const VOICE_LIVE_BARS_WINDOW = 56;

export function buildTerminalVoiceWaveform(
  dataPoints: readonly DataPoint[] | undefined,
): WaveformPoint[] {
  const points = waveformBarsFromAudioStudioDataPoints(
    (dataPoints ?? []).map((point, index) => ({
      id: typeof point.id === 'number' ? point.id : index,
      amplitude: point.amplitude,
      rms: point.rms,
      dB: point.dB,
      silent: point.silent,
      startTime: point.startTime,
      endTime: point.endTime,
      startPosition: point.startPosition,
      endPosition: point.endPosition,
      samples: point.samples,
    })),
  );
  return points.slice(Math.max(0, points.length - VOICE_LIVE_BARS_WINDOW));
}
