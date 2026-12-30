import { createVideoPlayer } from 'expo-video';

import { VoiceClipPlayback } from './voice-clip-playback';

/** The app has no audio player module; `expo-video` plays AAC and WAV files without a view. */
export const voiceClipPlayer = new VoiceClipPlayback((fileUri) =>
  createVideoPlayer({ uri: fileUri }),
);
