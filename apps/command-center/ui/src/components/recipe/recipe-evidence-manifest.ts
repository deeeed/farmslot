import { type EvidenceManifestStandalone, isRecord } from '@farmslot/protocol';

const MANIFEST_VIDEO_FILE_EXTENSION = /\.(mp4|mov|webm)$/i;

function labelForManifestVideoKey(key: string): string {
  const label = key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
  return `${label || 'Video'} recording`;
}

export interface EvidenceManifestParseResult {
  entries: EvidenceManifestStandalone[];
  droppedVideoEntryCount: number;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function entry(label: string, file: string, note: unknown): EvidenceManifestStandalone {
  return { label, file, ...(typeof note === 'string' ? { note } : {}) };
}

function pairEntries(value: unknown): EvidenceManifestStandalone[] {
  return records(value).flatMap((row) => {
    const label = typeof row.label === 'string' ? row.label : 'Before/after evidence';
    return (['before', 'after'] as const).flatMap((side) => {
      const file = row[side];
      return typeof file === 'string' ? [entry(`${label} — ${side}`, file, row.note)] : [];
    });
  });
}

function standaloneEntries(value: unknown): EvidenceManifestStandalone[] {
  return records(value).flatMap(({ label, file, note }) =>
    typeof label === 'string' && typeof file === 'string' ? [entry(label, file, note)] : [],
  );
}

/** The manifest has one note for its recordings, which every one of them shows. */
function videoEntries(value: unknown): EvidenceManifestParseResult {
  if (!isRecord(value)) return { entries: [], droppedVideoEntryCount: 0 };
  const files = Object.entries(value).filter(([key]) => key !== 'note' && key !== 'preferred');
  const entries = files.flatMap(([key, file]) =>
    typeof file === 'string' && MANIFEST_VIDEO_FILE_EXTENSION.test(file)
      ? [entry(labelForManifestVideoKey(key), file, value.note)]
      : [],
  );
  return { entries, droppedVideoEntryCount: files.length - entries.length };
}

export function parseEvidenceManifestEntries(json: unknown): EvidenceManifestParseResult {
  if (!isRecord(json)) return { entries: [], droppedVideoEntryCount: 0 };
  const videos = videoEntries(json.videos);
  const byFile = new Map<string, EvidenceManifestStandalone>();
  for (const row of [
    ...pairEntries(json.before_after_pairs),
    ...standaloneEntries(json.standalone),
    ...videos.entries,
  ])
    if (!byFile.has(row.file)) byFile.set(row.file, row);
  return { entries: [...byFile.values()], droppedVideoEntryCount: videos.droppedVideoEntryCount };
}
