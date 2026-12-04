import { type Clip, clipContentPath, clipViewerPath } from '@farmslot/protocol';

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

/** Unique lane/session sources present on clips, preserving newest-first order. */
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

/** Filter clips by kind, lane/source attribution, and case-insensitive search query. */
export function filterClips(clips: readonly Clip[], filters: ClipboardFilterState): Clip[] {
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

/** Convert a gateway WebSocket URL (`ws://...` or `wss://...`) into its HTTP(S) base URL. */
export function gatewayHttpBaseFromUrl(gatewayUrl: string | null | undefined): string | undefined {
  const trimmed = gatewayUrl?.trim();
  if (!trimmed) return undefined;
  const httpBase = trimmed
    .replace(/^ws:\/\//i, 'http://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/ws\/?$/i, '')
    .replace(/\/+$/u, '');
  return /^https?:\/\//i.test(httpBase) ? httpBase : undefined;
}

/** Absolute gateway viewer URL (`/clips/<slug-or-id>`) for sharing or opening externally. */
export function clipArtifactViewerUrl(
  gatewayUrl: string | null | undefined,
  clip: Pick<Clip, 'id' | 'slug'>,
): string | undefined {
  const base = gatewayHttpBaseFromUrl(gatewayUrl);
  if (!base) return undefined;
  return `${base}${clipViewerPath(clip)}`;
}

/** Absolute gateway sandboxed content URL (`/api/clips/<id>/content`) for authenticated WebView loading. */
export function clipArtifactContentUrl(
  gatewayUrl: string | null | undefined,
  clip: Pick<Clip, 'id' | 'artifact'>,
): string | undefined {
  const base = gatewayHttpBaseFromUrl(gatewayUrl);
  if (!base) return undefined;
  return `${base}${clipContentPath(clip)}`;
}

/**
 * Strictly allows only `about:blank` or the exact artifact content URL inside the
 * sandboxed Companion WebView, preventing navigation to external URLs, `file://`,
 * `javascript:`, or other gateway endpoints.
 */
export function isAllowedClipArtifactWebViewUrl(url: string, expectedContentUrl: string): boolean {
  const trimmed = url.trim();
  if (trimmed === 'about:blank' || trimmed.startsWith('about:blank#')) return true;
  try {
    const requested = new URL(trimmed);
    const expected = new URL(expectedContentUrl);
    if (requested.protocol !== 'http:' && requested.protocol !== 'https:') return false;
    return requested.origin === expected.origin && requested.pathname === expected.pathname;
  } catch {
    return false;
  }
}

/** Compact byte size label for artifact cards. */
export function formatArtifactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Compact relative timestamp (`just now`, `5m ago`, `2h ago`, `3d ago`). */
export function formatRelativeClipTime(iso: string, nowMs = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 14) return `${diffDays}d ago`;
  return new Date(parsed).toLocaleDateString();
}
