import { dropContentPath, type DropItem, dropViewerPath } from '@farmslot/protocol';
import { verifyResourceContent } from '@farmslot/protocol/client-cache';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';
import { fetchArtifactBytes } from '../../lib/held-content';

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

/** Unique lane/session sources present on drops, preserving newest-first order. */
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

/** Filter drops by kind, lane/source attribution, and case-insensitive search query. */
export function filterDrops(drops: readonly DropItem[], filters: DropFilterState): DropItem[] {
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

/** Gateway-relative viewer path (`/drops/<slug-or-id>`). */
export function dropArtifactViewerPathForItem(drop: Pick<DropItem, 'id' | 'slug'>): string {
  return dropViewerPath(drop);
}

/** Absolute gateway viewer URL (`/drops/<slug-or-id>`) for sharing or opening externally. */
export function dropArtifactViewerUrl(
  gatewayUrl: string | null | undefined,
  drop: Pick<DropItem, 'id' | 'slug' | 'artifact'>,
): string | undefined {
  const base = gatewayHttpBaseFromUrl(gatewayUrl);
  if (!base) return undefined;
  return `${base}${dropViewerPath(drop)}`;
}

/** Normalize a route query parameter (`string | string[] | undefined`) to a single trimmed lookup key. */
export function normalizeDropRouteParam(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed || undefined;
}

/** Resolve an artifact drop matching a deep-link `drop` route parameter by `id` or `slug`. */
export function findRequestedArtifactDrop(
  drops: readonly DropItem[],
  dropParam: string | string[] | undefined,
): DropItem | undefined {
  const key = normalizeDropRouteParam(dropParam);
  if (!key) return undefined;
  return drops.find(
    (entry) =>
      entry.kind === 'artifact' &&
      Boolean(entry.artifact) &&
      (entry.id === key || entry.slug === key),
  );
}

/** Absolute gateway sandboxed content URL (`/api/drops/<id>/content`) for authenticated WebView loading. */
export function dropArtifactContentUrl(
  gatewayUrl: string | null | undefined,
  drop: Pick<DropItem, 'id' | 'artifact'>,
): string | undefined {
  const base = gatewayHttpBaseFromUrl(gatewayUrl);
  if (!base) return undefined;
  return `${base}${dropContentPath(drop)}`;
}

/**
 * Strictly allows only `about:blank` or the exact artifact content URL inside the
 * sandboxed Companion WebView, preventing navigation to external URLs, `file://`,
 * `javascript:`, or other gateway endpoints.
 */
export function isAllowedDropArtifactWebViewUrl(url: string, expectedContentUrl: string): boolean {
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
export function formatRelativeDropTime(iso: string, nowMs = Date.now()): string {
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

/** Markdown drops render natively instead of as raw text in a WebView. */
export function isMarkdownDropArtifact(drop: Pick<DropItem, 'artifact'>): boolean {
  return drop.artifact?.contentType === 'text/markdown';
}

export const DROP_REVISION_CHANGED_MESSAGE =
  'This drop was republished since the list loaded. Waiting for the new revision…';

/**
 * A drop's newest revision in the live list: `--slug` republishes keep the id and content URL
 * but change the artifact, so a held list item is resolved again before it is shown or read.
 */
export function currentDropRevision(drops: readonly DropItem[], drop: DropItem): DropItem {
  return drops.find((entry) => entry.id === drop.id) ?? drop;
}

/**
 * Read a markdown drop's text through the authenticated gateway artifact fetch. The content URL
 * serves the drop's current revision, so bytes that do not match the shown revision's `sha256`
 * are rejected rather than displayed under the earlier revision's title and size.
 */
export async function fetchDropMarkdown(
  contentUrl: string,
  sha256: string,
  headers: GatewayHttpAuthHeaders | undefined,
  signal: AbortSignal,
): Promise<string> {
  const bytes = await fetchArtifactBytes(contentUrl, headers ?? {}, signal);
  if (!verifyResourceContent({ kind: 'artifact', id: sha256 }, bytes))
    throw new Error(DROP_REVISION_CHANGED_MESSAGE);
  return new TextDecoder().decode(bytes);
}
