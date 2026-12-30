import type { VoiceClip } from './voice-clip';
import { VoiceClipStore, type VoiceClipStoreDeps } from './voice-clip-store';

/** A store whose records live in memory and whose waits end at once. */
export function createTestVoiceClips(overrides: Partial<VoiceClipStoreDeps> = {}) {
  const saved = new Map<string, VoiceClip>();
  const removed: string[] = [];
  const waits: number[] = [];
  const warnings: string[] = [];
  let ids = 0;
  const store = new VoiceClipStore({
    records: {
      load: async () => ({ clips: [...saved.values()], damaged: 0 }),
      save: async (clip) => void saved.set(clip.id, clip),
      removeRecord: async (id) => void saved.delete(id),
      remove: async (clip) => {
        saved.delete(clip.id);
        removed.push(clip.fileUri);
      },
      locate: async (clip) => clip.fileUri,
    },
    transcribeOnGateway: async () => ({
      status: 'transcript_ready',
      transcript: 'from the gateway',
      message: '',
    }),
    transcribeOnDevice: async () => ({
      status: 'transcript_ready',
      transcript: 'from the device',
      message: '',
    }),
    downloadModel: async () => undefined,
    wait: async (ms) => void waits.push(ms),
    createId: () => `clip-${(ids += 1)}`,
    now: () => 1_700_000_000_000 + ids,
    warn: (message) => void warnings.push(message),
    ...overrides,
  });
  return { store, saved, removed, waits, warnings };
}

export const TEST_CLIP_OWNER = {
  scope: 'local:copilot-session',
  gatewayKey: 'profile-1',
  principalId: 'owner-1',
};

export const TEST_RECORDING = {
  owner: TEST_CLIP_OWNER,
  intent: 'send' as const,
  engine: 'gateway' as const,
  modelId: null,
  fileUri: 'file:///docs/farmslot-voice-dictation-1-1.m4a',
  mimeType: 'audio/mp4',
  durationMs: 7_000,
};

/** Lets every settled promise run its callbacks. */
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
