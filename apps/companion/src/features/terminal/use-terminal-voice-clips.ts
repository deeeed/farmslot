import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useRef } from 'react';

import { buildPersistedVoiceDraft, voiceDraftStorageKey } from '../../lib/voice-draft-storage';
import {
  extractRecordedAudioAsset,
  type GatewayRecordingResultLike,
} from '../native-conversation/gateway-voice-dictation';
import { mergeDictatedTranscript } from '../native-conversation/local-voice-dictation';
import type { VoiceClipCells } from '../voice-clips/components/VoiceClipCell';
import { useVoiceClipOwner, useVoiceClipText } from '../voice-clips/use-voice-clips';
import type { VoiceClipOwner } from '../voice-clips/voice-clip';
import { normalizeFileUri } from '../voice-clips/voice-clip-records';
import { voiceClips } from '../voice-clips/voice-clips';

interface TerminalRecorder {
  stopRecording: () => Promise<
    (GatewayRecordingResultLike & { durationMs: number }) | null | undefined
  >;
}

export interface TerminalVoiceDraft {
  transcript: string;
  draft: string;
}

export interface TerminalVoiceClips {
  cells: VoiceClipCells;
  /** Call once the microphone is recording: this pane owns what is said from here on. */
  recordingStarted: () => void;
  /** Stops the recorder and keeps the recording; its text joins the pane's draft when ready. */
  finishRecording: () => Promise<void>;
}

/**
 * Keeps a pane's voice recordings until their text is in the pane's saved draft, through a failed
 * transcription, a closed pane or a restarted app.
 */
export function useTerminalVoiceClips({
  pane,
  recorder,
  modelId,
  draftReady,
  current,
  onDraft,
}: {
  pane: string;
  recorder: TerminalRecorder;
  modelId: string;
  /** The pane's saved draft has been read, so adding to it overwrites nothing. */
  draftReady: boolean;
  current: TerminalVoiceDraft;
  onDraft: (next: TerminalVoiceDraft) => void;
}): TerminalVoiceClips {
  const owner = useVoiceClipOwner(`terminal:${pane}`);
  const latest = useRef({ owner, recorder, modelId, current, onDraft });
  latest.current = { owner, recorder, modelId, current, onDraft };
  const recording = useRef<{ owner: VoiceClipOwner; modelId: string } | null>(null);

  const finish = useCallback(async (interruption?: string) => {
    const started = recording.current;
    if (!started) return;
    recording.current = null;
    const result = await latest.current.recorder.stopRecording();
    const asset = extractRecordedAudioAsset(result);
    if (!result || !asset) throw new Error('Recording stopped without producing an audio file.');
    await voiceClips.add({
      ...started,
      intent: 'draft',
      engine: 'device',
      fileUri: normalizeFileUri(asset.fileUri),
      mimeType: asset.mimeType,
      durationMs: result.durationMs,
      interruption,
    });
  }, []);

  useEffect(
    () => () => {
      void finish('Recording stopped when you left the terminal. Your recording is safe.').catch(
        (cause) => console.warn('[terminal-voice] Could not keep a recording:', cause),
      );
    },
    [finish, pane],
  );

  const cells = useVoiceClipText(owner, draftReady && pane !== '', async (transcript) => {
    const { current: shown, onDraft: show } = latest.current;
    const merged = shown.draft.trim()
      ? { ...shown, draft: mergeDictatedTranscript(shown.draft, transcript) }
      : { ...shown, transcript: mergeDictatedTranscript(shown.transcript, transcript) };
    show(merged);
    // The recording goes only once its text is on disk.
    await AsyncStorage.setItem(
      voiceDraftStorageKey(pane),
      JSON.stringify(buildPersistedVoiceDraft({ pane, ...merged })),
    );
  });

  const recordingStarted = useCallback(() => {
    recording.current = { owner: latest.current.owner, modelId: latest.current.modelId };
  }, []);
  const finishRecording = useCallback(() => finish(), [finish]);
  return { cells, recordingStarted, finishRecording };
}
