/** What the on-device engines read: 16 kHz mono PCM, recorded straight to a WAV file. */
export interface DictationRecordingConfig {
  sampleRate: 16000;
  channels: 1;
  encoding: 'pcm_16bit';
  intervalAnalysis: 100;
  segmentDurationMs: 100;
  keepAwake: false;
  showNotification: false;
  enableProcessing: true;
  keepFullAnalysis: false;
  filename: string;
  android: { audioSource: 'voiceRecognition' };
  output: { primary: { enabled: true } };
}

export function buildDeviceDictationRecordingConfig(filename: string): DictationRecordingConfig {
  return {
    sampleRate: 16000,
    channels: 1,
    encoding: 'pcm_16bit',
    intervalAnalysis: 100,
    segmentDurationMs: 100,
    keepAwake: false,
    showNotification: false,
    enableProcessing: true,
    keepFullAnalysis: false,
    filename,
    android: { audioSource: 'voiceRecognition' },
    output: { primary: { enabled: true } },
  };
}
