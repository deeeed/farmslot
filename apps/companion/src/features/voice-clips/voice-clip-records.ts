import * as FileSystem from 'expo-file-system/legacy';

import { DICTATION_TEMP_FILE_EXTENSIONS } from '../native-conversation/local-voice-dictation';

import { type VoiceClip, voiceClipHasRecording } from './voice-clip';
import type { VoiceClipRecords } from './voice-clip-store';

/** On-device recognizers read WAV only; a gateway clip is converted to a file with this name. */
export const VOICE_CLIP_WAV_PREFIX = 'farmslot-voice-asr-';

/** `<clip id>.<revision>.json` */
const RECORD_NAME = /^(.+)\.(\d+)\.json$/;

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
const recordUri = (id: string, revision: number) => `${recordsDirectory()}${id}.${revision}.json`;

async function recordNames(): Promise<string[]> {
  if (!(await FileSystem.getInfoAsync(recordsDirectory())).exists) return [];
  return FileSystem.readDirectoryAsync(recordsDirectory());
}

/** The revisions of one clip's record on disk, newest first. */
function revisionsOf(names: readonly string[], id: string): number[] {
  return names
    .flatMap((name) => {
      const match = RECORD_NAME.exec(name);
      return match?.[1] === id ? [Number(match[2])] : [];
    })
    .sort((a, b) => b - a);
}

async function readRecord(uri: string): Promise<VoiceClip | null> {
  try {
    return parseRecord(await FileSystem.readAsStringAsync(uri));
  } catch (cause) {
    // Cut off while it was written: the revision before it is still there.
    console.warn('[voice-clips] Unreadable record:', uri, cause);
    return null;
  }
}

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
 * One JSON record per clip. A change writes a new revision before the old one is deleted, so a
 * crash in between leaves a whole one. The recording itself stays where the recorder wrote it.
 */
export const voiceClipRecords: VoiceClipRecords = {
  async load() {
    await deleteLeftoverConversions();
    const names = await recordNames();
    const ids = new Set(names.map((name) => RECORD_NAME.exec(name)?.[1] ?? name));
    const clips: VoiceClip[] = [];
    let damaged = 0;
    for (const id of ids) {
      let clip: VoiceClip | null = null;
      for (const revision of revisionsOf(names, id)) {
        clip = await readRecord(recordUri(id, revision));
        if (clip) break;
      }
      if (clip) clips.push(clip);
      else damaged += 1;
    }
    return { clips, damaged };
  },
  async save(clip) {
    await FileSystem.makeDirectoryAsync(recordsDirectory(), { intermediates: true });
    const old = revisionsOf(await recordNames(), clip.id);
    await FileSystem.writeAsStringAsync(
      recordUri(clip.id, (old[0] ?? 0) + 1),
      JSON.stringify(clip),
    );
    for (const revision of old) {
      await FileSystem.deleteAsync(recordUri(clip.id, revision), { idempotent: true });
    }
  },
  async removeRecord(id) {
    for (const revision of revisionsOf(await recordNames(), id)) {
      await FileSystem.deleteAsync(recordUri(id, revision), { idempotent: true });
    }
  },
  async remove(clip) {
    // The record goes first: a recording without one is swept later, never shown again.
    await voiceClipRecords.removeRecord(clip.id);
    if (voiceClipHasRecording(clip)) {
      await FileSystem.deleteAsync(clip.fileUri, { idempotent: true });
    }
  },
  async locate(clip) {
    if (!voiceClipHasRecording(clip)) return null;
    const name = clip.fileUri.slice(clip.fileUri.lastIndexOf('/') + 1);
    // A claim is written before the recorder picks the extension.
    const names = name.includes('.')
      ? [name]
      : DICTATION_TEMP_FILE_EXTENSIONS.map((extension) => `${name}${extension}`);
    const uris = [clip.fileUri, ...names.map((file) => `${documentDirectory()}${file}`)];
    for (const uri of uris) {
      if ((await FileSystem.getInfoAsync(uri)).exists) return uri;
    }
    return null;
  },
};
