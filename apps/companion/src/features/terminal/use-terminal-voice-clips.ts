import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { buildPersistedVoiceDraft, voiceDraftStorageKey } from '../../lib/voice-draft-storage';
import {
  extractRecordedAudioAsset,
  type GatewayRecordingResultLike,
  inferAudioMimeTypeFromUri,
} from '../native-conversation/gateway-voice-dictation';
import { mergeDictatedTranscript } from '../native-conversation/local-voice-dictation';
import type { VoiceClipCells } from '../voice-clips/components/VoiceClipCell';
import {
  useGatewayTranscriptionAllowed,
  useVoiceClipOwner,
  useVoiceClips,
} from '../voice-clips/use-voice-clips';
import { nextVoiceClipToDeliver, type VoiceClipOwner } from '../voice-clips/voice-clip';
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
  /** Call once the microphone is recording, with its file: this pane owns what is said. */
  recordingStarted: (fileUri: string) => void;
  /** Stops the recorder and keeps the recording; its text joins the pane's draft when ready. */
  finishRecording: () => Promise<void>;
}

interface ActiveRecording {
  owner: VoiceClipOwner;
  modelId: string;
  fileUri: string;
  startedAt: number;
}

const LEFT_MESSAGE = 'Recording stopped when you left the terminal. Your recording is safe.';

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function savePaneDraft(pane: string, draft: TerminalVoiceDraft): Promise<void> {
  const persisted = buildPersistedVoiceDraft({ pane, ...draft });
  const key = voiceDraftStorageKey(pane);
  return persisted
    ? AsyncStorage.setItem(key, JSON.stringify(persisted))
    : AsyncStorage.removeItem(key);
}

/** Stops the recorder. One that already stopped by itself rejects, but its file is there. */
async function stopTerminalRecorder(recorder: TerminalRecorder, started: ActiveRecording) {
  const recorded = {
    fileUri: started.fileUri,
    mimeType: inferAudioMimeTypeFromUri(started.fileUri),
    durationMs: Date.now() - started.startedAt,
  };
  let failure: unknown;
  try {
    const result = await recorder.stopRecording();
    const asset = extractRecordedAudioAsset(result);
    if (result && asset) {
      return {
        fileUri: normalizeFileUri(asset.fileUri),
        mimeType: asset.mimeType,
        durationMs: result.durationMs,
      };
    }
  } catch (cause) {
    failure = cause;
  }
  if (recorded.fileUri && (await FileSystem.getInfoAsync(recorded.fileUri)).exists) return recorded;
  throw failure ?? new Error('Recording stopped without producing an audio file.');
}

/**
 * Keeps a pane's voice recordings until their text is in the pane's saved draft, through a failed
 * transcription, a closed pane or a restarted app.
 */
export function useTerminalVoiceClips({
  pane,
  recorder,
  modelId,
  hydratedPane,
  draftBusy,
  current,
  onDraft,
}: {
  pane: string;
  recorder: TerminalRecorder;
  modelId: string;
  /** The pane whose saved draft has been read, so adding to it overwrites nothing. */
  hydratedPane: string;
  /** A send, a format or a new recording is about to replace the draft: text waits for it. */
  draftBusy: readonly boolean[];
  current: TerminalVoiceDraft;
  onDraft: (next: TerminalVoiceDraft) => void;
}): TerminalVoiceClips {
  const owner = useVoiceClipOwner(`terminal:${pane}`);
  const clips = useVoiceClips(owner);
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  const latest = useRef({ owner, recorder, modelId, current, onDraft });
  latest.current = { owner, recorder, modelId, current, onDraft };
  const recording = useRef<ActiveRecording | null>(null);
  const mounted = useRef(true);
  /** Clips whose text is in the draft while its save has failed: a retry only saves again. */
  const added = useRef(new Set<string>());

  const finish = useCallback(async (interruption?: string) => {
    const started = recording.current;
    if (!started) return;
    recording.current = null;
    const file = await stopTerminalRecorder(latest.current.recorder, started);
    await voiceClips.add({
      ...file,
      owner: started.owner,
      modelId: started.modelId,
      intent: 'draft',
      engine: 'device',
      interruption,
    });
  }, []);
  const leave = useCallback(() => {
    finish(LEFT_MESSAGE).catch((cause) =>
      console.warn('[terminal-voice] Could not keep a recording:', cause),
    );
  }, [finish]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      added.current.clear();
      leave();
    };
  }, [leave, pane]);

  const ready = pane !== '' && hydratedPane === pane && !draftBusy.includes(true);
  const next = ready ? nextVoiceClipToDeliver(clips) : undefined;
  useEffect(() => {
    if (!next || !voiceClips.beginDelivery(next.id)) return;
    const { id, transcript } = next;
    let draft = latest.current.current;
    if (!added.current.has(id)) {
      const field = draft.draft.trim() ? 'draft' : 'transcript';
      draft = { ...draft, [field]: mergeDictatedTranscript(draft[field], transcript ?? '') };
      // Shown before it is saved, so a Send tapped now takes it along.
      latest.current.onDraft(draft);
      added.current.add(id);
    }
    // The recording goes only once its text is on disk.
    savePaneDraft(pane, draft).then(
      () => voiceClips.complete(id),
      (cause: unknown) =>
        voiceClips.failDelivery(id, `Its text could not be saved: ${errorText(cause)}`),
    );
  }, [next, pane]);

  const recordingStarted = useCallback(
    (fileUri: string) => {
      const { owner: startedBy, modelId: startedWith } = latest.current;
      recording.current = {
        owner: startedBy,
        modelId: startedWith,
        fileUri: normalizeFileUri(fileUri),
        startedAt: Date.now(),
      };
      // The pane closed while the microphone was opening: nobody is left to stop it.
      if (!mounted.current) leave();
    },
    [leave],
  );
  const onDiscard = useCallback((clipId: string) => void voiceClips.discard(clipId), []);
  const cells = useMemo(
    () => ({ clips, gatewayAllowed, onDiscard }),
    [clips, gatewayAllowed, onDiscard],
  );
  const finishRecording = useCallback(() => finish(), [finish]);
  return { cells, recordingStarted, finishRecording };
}
