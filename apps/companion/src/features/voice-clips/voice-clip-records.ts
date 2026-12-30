import * as FileSystem from 'expo-file-system/legacy';

import type { VoiceClip } from './voice-clip';
import type { VoiceClipRecords } from './voice-clip-store';

/** On-device recognizers read WAV only; a gateway clip is converted to a file with this name. */
export const VOICE_CLIP_WAV_PREFIX = 'farmslot-voice-asr-';

const RECORD_SUFFIX = '.json';

/** Android recordings come as `file:/data/…`; the file APIs and players want `file:///data/…`. */
export function normalizeFileUri(uri: string): string {
  if (uri.startsWith('/')) return `file://${uri}`;
  return uri.replace(/^file:\/(?!\/)/, 'file:///');
}

function documentDirectory(): string {
  if (!FileSystem.documentDirectory) throw new Error('This device has no document directory.');
  return FileSystem.documentDirectory;
}

const recordsDirectory = () => `${documentDirectory()}voice-clips/`;
const recordUri = (id: string) => `${recordsDirectory()}${id}${RECORD_SUFFIX}`;

function parseRecord(raw: string): VoiceClip | null {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') return null;
  const clip = parsed as Partial<VoiceClip>;
  const complete =
    typeof clip.id === 'string' &&
    typeof clip.scope === 'string' &&
    typeof clip.gatewayKey === 'string' &&
    typeof clip.fileUri === 'string' &&
    typeof clip.commandId === 'string';
  return complete ? (clip as VoiceClip) : null;
}

/** Deletes conversions an earlier launch did not get to delete. */
async function deleteLeftoverConversions(): Promise<void> {
  const names = await FileSystem.readDirectoryAsync(documentDirectory());
  for (const name of names) {
    if (!name.startsWith(VOICE_CLIP_WAV_PREFIX)) continue;
    await FileSystem.deleteAsync(`${documentDirectory()}${name}`, { idempotent: true });
  }
}

/**
 * One JSON record per clip. The recording itself stays where the recorder wrote it, so there is no
 * moment at which a crash leaves neither the old file nor the new one.
 */
export const voiceClipRecords: VoiceClipRecords = {
  async load() {
    await deleteLeftoverConversions();
    if (!(await FileSystem.getInfoAsync(recordsDirectory())).exists) return [];
    const clips: VoiceClip[] = [];
    for (const name of await FileSystem.readDirectoryAsync(recordsDirectory())) {
      if (!name.endsWith(RECORD_SUFFIX)) continue;
      try {
        const clip = parseRecord(
          await FileSystem.readAsStringAsync(`${recordsDirectory()}${name}`),
        );
        if (clip) clips.push(clip);
        else console.warn('[voice-clips] Skipped an incomplete record:', name);
      } catch (cause) {
        // One unreadable record must not hide the other clips. The file stays for inspection.
        console.warn('[voice-clips] Skipped an unreadable record:', name, cause);
      }
    }
    return clips;
  },
  async save(clip) {
    await FileSystem.makeDirectoryAsync(recordsDirectory(), { intermediates: true });
    await FileSystem.writeAsStringAsync(recordUri(clip.id), JSON.stringify(clip));
  },
  async remove(clip) {
    // The record goes first: a recording without one is swept later, never shown again.
    await FileSystem.deleteAsync(recordUri(clip.id), { idempotent: true });
    await FileSystem.deleteAsync(clip.fileUri, { idempotent: true });
  },
  async locate(clip) {
    const name = clip.fileUri.slice(clip.fileUri.lastIndexOf('/') + 1);
    for (const uri of [clip.fileUri, `${documentDirectory()}${name}`]) {
      if ((await FileSystem.getInfoAsync(uri)).exists) return uri;
    }
    return null;
  },
};
