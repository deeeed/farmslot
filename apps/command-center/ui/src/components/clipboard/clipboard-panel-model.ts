import { type Clip, clipArtifactShortBadge } from '@farmslot/protocol';

export type ClipboardKindFilter = 'all' | 'artifact' | 'link' | 'text';

export interface ClipboardFilterState {
  kind: ClipboardKindFilter;
  source: string;
  search: string;
}

export const CLIPBOARD_KIND_FILTERS: readonly { id: ClipboardKindFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'artifact', label: 'Artifacts' },
  { id: 'link', label: 'Links' },
  { id: 'text', label: 'Text' },
];

export function deriveClipboardSources(clips: readonly Clip[]): string[] {
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const clip of clips) {
    const source = clip.source?.trim();
    if (!source || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}

export function filterClipboardItems(
  clips: readonly Clip[],
  filters: ClipboardFilterState,
): Clip[] {
  const query = filters.search.trim().toLowerCase();
  const sourceFilter = filters.source.trim();
  return clips.filter((clip) => {
    if (filters.kind !== 'all' && clip.kind !== filters.kind) return false;
    if (sourceFilter && (clip.source?.trim() ?? '') !== sourceFilter) return false;
    if (!query) return true;
    const haystacks = [
      clip.label,
      clip.text,
      clip.source,
      clip.sourceKind,
      clip.slug,
      clip.principalId,
      clip.artifact?.fileName,
      clip.artifact?.contentType,
      ...(clip.tags ?? []),
    ];
    return haystacks.some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(query),
    );
  });
}

export function clipBadgeLabel(clip: Clip): string {
  if (clip.kind === 'artifact' && clip.artifact) {
    return clipArtifactShortBadge(clip.artifact.contentType);
  }
  return clip.kind === 'link' ? 'LINK' : 'TEXT';
}

export function formatClipBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isImageArtifact(clip: Clip): boolean {
  const ct = clip.artifact?.contentType;
  return ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/webp';
}
