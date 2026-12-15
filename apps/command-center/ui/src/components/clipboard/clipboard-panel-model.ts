import {
  type ClipListResult,
  dropArtifactShortBadge,
  type DropItem,
  dropViewerPath,
} from '@farmslot/protocol';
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

export function dropBadgeLabel(drop: DropItem): string {
  if (drop.kind === 'artifact' && drop.artifact) {
    return dropArtifactShortBadge(drop.artifact.contentType);
  }
  return drop.kind === 'link' ? 'LINK' : 'TEXT';
}
export const clipBadgeLabel = dropBadgeLabel;

export function formatDropBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
export const formatClipBytes = formatDropBytes;

export function isImageArtifact(drop: DropItem): boolean {
  const ct = drop.artifact?.contentType;
  return ct === 'image/png' || ct === 'image/jpeg' || ct === 'image/webp';
}

/**
 * Derive a clean, token-free shareable viewer URL for a drop artifact.
 * Prefers the namespace confirmed by an active gateway grant (`viewerUrl` with query stripped),
 * and otherwise matches the item's `artifact.path` namespace (`/api/clips/` → `/clips/`,
 * `/api/drops/` → `/drops/`) so links copied against older gateways never 404.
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
  const viewerPath = drop.artifact?.path?.startsWith('/api/clips/')
    ? `/clips/${encodeURIComponent(drop.slug ?? drop.id)}`
    : dropViewerPath(drop);
  return `${origin.replace(/\/+$/u, '')}${viewerPath}`;
}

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
  query: ResourceQueryState<ClipListResult>,
  missingSelection: boolean,
) {
  if (query.error) return query.error.message;
  if (!query.data) return 'Loading drops…';
  if (missingSelection) return 'The selected drop is unavailable.';
  return undefined;
}
