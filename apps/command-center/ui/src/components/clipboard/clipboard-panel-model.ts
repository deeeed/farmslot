import { type DropItem, type DropListResult, dropViewerPath } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { selectedDrop } from './clipboard-panel-url-state.js';

export type DropKindFilter = 'all' | 'artifact' | 'link' | 'text';
export type ClipboardKindFilter = DropKindFilter;

export interface DropFilterState {
  kind: DropKindFilter;
  source: string;
  search: string;
}
export type ClipboardFilterState = DropFilterState;

export const DROP_KIND_FILTERS: readonly { id: DropKindFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'artifact', label: 'Artifacts' },
  { id: 'link', label: 'Links' },
  { id: 'text', label: 'Text' },
];
export const CLIPBOARD_KIND_FILTERS = DROP_KIND_FILTERS;

export function deriveDropSources(drops: readonly DropItem[]): string[] {
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const drop of drops) {
    const source = drop.source?.trim();
    if (!source || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}
export const deriveClipboardSources = deriveDropSources;

export function filterDropItems(drops: readonly DropItem[], filters: DropFilterState): DropItem[] {
  const query = filters.search.trim().toLowerCase();
  const sourceFilter = filters.source.trim();
  return drops.filter((drop) => {
    if (filters.kind !== 'all' && drop.kind !== filters.kind) return false;
    if (sourceFilter && (drop.source?.trim() ?? '') !== sourceFilter) return false;
    if (!query) return true;
    const haystacks = [
      drop.label,
      drop.text,
      drop.source,
      drop.sourceKind,
      drop.slug,
      drop.principalId,
      drop.artifact?.fileName,
      drop.artifact?.contentType,
      ...(drop.tags ?? []),
    ];
    return haystacks.some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(query),
    );
  });
}
export const filterClipboardItems = filterDropItems;

export function formatDropBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** A drop's display title: its label, file name, or kind. */
export function dropTitle(drop: DropItem): string {
  return drop.label ?? drop.artifact?.fileName ?? (drop.kind === 'link' ? 'Link' : 'Drop');
}

/** One version of a drop's file: another key is another file to read, or to read differently. */
export function dropArtifactKey(drop: DropItem | undefined): string {
  const artifact = drop?.artifact;
  return drop && artifact ? `${drop.id}:${artifact.sha256}:${artifact.contentType}` : '';
}

export function isImageArtifact(drop: DropItem): boolean {
  const ct = drop.artifact?.contentType;
  return ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/webp';
}

export function isMarkdownArtifact(drop: Pick<DropItem, 'artifact'>): boolean {
  return drop.artifact?.contentType === 'text/markdown';
}

/** A Markdown drop small enough to read and format inline; larger ones keep the raw frame. */
export function isFormattedMarkdownDrop(
  drop: Pick<DropItem, 'artifact'>,
  maxBytes: number,
): boolean {
  return isMarkdownArtifact(drop) && (drop.artifact?.byteLength ?? 0) <= maxBytes;
}

/**
 * Derive a clean, token-free shareable viewer URL for a drop artifact: the active gateway
 * grant's `viewerUrl` with its query stripped, else `/drops/<slug-or-id>`.
 */
export function resolveDropShareViewerUrl(
  origin: string,
  drop: Pick<DropItem, 'id' | 'slug' | 'artifact'>,
  grantedViewerUrl?: string,
): string {
  if (grantedViewerUrl) {
    try {
      const parsed = new URL(grantedViewerUrl, origin);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      // Fall through to path-based derivation below.
    }
  }
  return `${origin.replace(/\/+$/u, '')}${dropViewerPath(drop)}`;
}

/** Drop files run in an opaque origin: no same-origin access, forms, downloads or top navigation. */
export const DROP_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

/**
 * Match a browser `securitypolicyviolation` event's `blockedURI` against the active drop
 * iframe URL so older Desktop builds (`frame-src 'self'`) degrade to an explicit fallback.
 */
export function isBlockedDropFrameViolation(
  effectiveDirective: string,
  blockedUri: string,
  contentUrl: string | undefined,
  baseHref: string,
): boolean {
  if (effectiveDirective !== 'frame-src' || !blockedUri || !contentUrl) return false;
  try {
    const blocked = new URL(blockedUri, baseHref);
    const target = new URL(contentUrl, baseHref);
    return blocked.origin === target.origin;
  } catch {
    return false;
  }
}

export function dropsViewState(
  drops: DropItem[],
  kind: DropKindFilter,
  source: string,
  search: string,
  key: string,
) {
  const sources = deriveDropSources(drops);
  const activeSource = sources.includes(source) ? source : '';
  const filtered = filterDropItems(drops, { kind, source: activeSource, search });
  const selected = selectedDrop(key ? drops : filtered, key);
  return { drops, sources, activeSource, filtered, selected };
}

/** A missing selection is conclusive only after the list has loaded. */
export function dropPreviewNotice(
  query: ResourceQueryState<DropListResult>,
  missingSelection: boolean,
) {
  if (!query.data) return query.error?.message ?? 'Loading drops…';
  if (missingSelection) return 'The selected drop is unavailable.';
  return undefined;
}
