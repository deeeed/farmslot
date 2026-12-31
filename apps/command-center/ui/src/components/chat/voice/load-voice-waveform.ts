/**
 * A missing file of a replaced build reloads the page (stale-chunk-reload.ts), which would lose the
 * recording. Prevented, the failure of this file neither reloads nor throws, and the recording goes
 * on without its waveform. Failures that name another file are left alone; Safari names none.
 */
export const keepRecording = (failure: Event & { payload?: unknown }): void => {
  const reason = String(failure.payload);
  if (reason.includes('/voice-waveform') || !reason.includes('/assets/')) failure.preventDefault();
};

/** Loads the waveform of the recording bar. */
export async function loadVoiceWaveform(): Promise<void> {
  window.addEventListener('vite:preloadError', keepRecording);
  try {
    await import('./voice-waveform.js');
  } finally {
    window.removeEventListener('vite:preloadError', keepRecording);
  }
}
