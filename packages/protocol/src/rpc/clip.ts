// drop.push / drop.list / drop.compare / drop.delete:
// shared hub for live sandboxed HTML reports/boards, markdown specs, links, and quick text snippets.

import {
  clipTextLinkParts,
  FARMSLOT_DEEP_LINK_SCHEMES,
  type FarmslotDeepLinkScheme,
  textLinkParts,
} from '../client-cache/text-links.js';

export { FARMSLOT_DEEP_LINK_SCHEMES, type FarmslotDeepLinkScheme };
export const dropTextLinkParts = clipTextLinkParts;

/** Largest drop text in UTF-8 bytes. */
export const DROP_TEXT_MAX_BYTES = 64 * 1024;
/** Largest drop artifact payload in raw bytes (5 MiB). */
export const DROP_ARTIFACT_MAX_BYTES = 5 * 1024 * 1024;
export const DROP_LABEL_MAX_LENGTH = 120;
export const DROP_SOURCE_MAX_LENGTH = 120;
export const DROP_TAGS_MAX_COUNT = 8;
export const DROP_TAG_MAX_LENGTH = 32;
export const DROP_SLUG_MAX_LENGTH = 64;
export const DROP_FILE_NAME_MAX_LENGTH = 120;
/** Drops the gateway keeps for the farm; older unslugged drops are evicted first. */
export const DROP_HISTORY_LIMIT = 200;
/** Bytes of previous revisions the gateway keeps for the farm; the least recently pushed go first. */
export const DROP_PREVIOUS_MAX_BYTES = 64 * 1024 * 1024;
/** Text `drop.compare` diffs; a pair over any of these returns metadata without hunks. */
export const DROP_COMPARE_MAX_REVISION_BYTES = 1024 * 1024;
export const DROP_COMPARE_MAX_REVISION_LINES = 20_000;
export const DROP_COMPARE_MAX_EDITS = 1_500;
export const DROP_COMPARE_MAX_HUNK_BYTES = 256 * 1024;
/** Query parameter carrying a short-lived HMAC grant for sandboxed drop artifact delivery. */
export const DROP_GRANT_PARAM = '_fs_drop';

export const DROP_ARTIFACT_CONTENT_TYPES = [
  'text/html',
  'image/svg+xml',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type DropArtifactContentType = (typeof DROP_ARTIFACT_CONTENT_TYPES)[number];

export const DROP_ARTIFACT_EXTENSION_TO_CONTENT_TYPE: Readonly<
  Record<string, DropArtifactContentType>
> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export const DROP_SOURCE_KINDS = ['tmux', 'copilot', 'worker', 'cli'] as const;
/** Artifact types whose previous revision is kept and can be compared as text. */
export const DROP_REVISION_CONTENT_TYPES = ['text/html', 'text/markdown'] as const;
export type DropRevisionContentType = (typeof DROP_REVISION_CONTENT_TYPES)[number];

export type DropSourceKind = (typeof DROP_SOURCE_KINDS)[number];

export type DropVisibility = 'farm' | 'public';

/** `link` drops hold exactly one http(s) or Farmslot deep-link URL in `text`; `artifact` drops attach a sandboxed file served by the gateway. */
export type DropKind = 'text' | 'link' | 'artifact';

export interface DropArtifact {
  contentType: DropArtifactContentType;
  fileName?: string;
  byteLength: number;
  sha256: string;
  /** Gateway-relative authenticated content endpoint (`/api/drops/<id>/content`). */
  path: string;
}

/** One stored version of a slugged HTML or Markdown drop. */
export interface DropRevision {
  contentType: DropRevisionContentType;
  byteLength: number;
  sha256: string;
  pushedAt: string;
}

export interface DropArtifactPushInput {
  contentBase64: string;
  contentType: string;
  fileName?: string;
}

export interface DropArtifactGrant {
  /** Gateway-relative sandboxed content URL with short-lived HMAC grant. */
  contentUrl: string;
  /** Gateway-relative browser viewer URL with short-lived HMAC grant. */
  viewerUrl: string;
}

export interface DropItem {
  id: string;
  kind: DropKind;
  text: string;
  label?: string;
  /** Title the gateway read from the file of an artifact pushed with neither label nor slug. */
  title?: string;
  /** The principal that pushed it. */
  principalId: string;
  /** The session or lane that pushed it, e.g. a tmux session name. */
  source?: string;
  sourceKind?: DropSourceKind;
  tags?: string[];
  /** The lead-driven run whose worker pushed it, as the gateway verified it (ADR-088). */
  runId?: string;
  /** Stable lowercase slug for live-updating canonical drops (e.g. `farm-board`). */
  slug?: string;
  /** Future-ready visibility scope; currently only `'farm'` is supported. */
  visibility?: DropVisibility;
  /** Lightweight artifact metadata; raw bytes are fetched via `artifact.path`. */
  artifact?: DropArtifact;
  /** The last different version of a slugged HTML or Markdown drop, while the gateway keeps it. */
  previous?: DropRevision;
  createdAt: string;
  updatedAt?: string;
}
export type Drop = DropItem;

export interface DropPushParams {
  text?: string;
  kind?: DropKind;
  label?: string;
  source?: string;
  sourceKind?: DropSourceKind;
  tags?: string[];
  slug?: string;
  visibility?: DropVisibility;
  artifact?: DropArtifactPushInput;
  /** The run the pusher says it works for; kept only when the gateway can confirm it. */
  runId?: string;
  /** Advisory session claim from the pushing process's environment (ADR-079). */
  nativeSession?: import('./native-session-links.js').NativeSessionAttributionClaim;
}

export type DropListParams = Record<string, never>;

export interface DropPushResult {
  drop: DropItem;
  /**
   * Session attribution, kept apart from the authenticated `drop.principalId`. `verified` is false
   * when the gateway holds no session-links record for the claimed session, so nothing was linked.
   */
  nativeSession?: import('./native-session-links.js').NativeSessionAttributionClaim & {
    verified: boolean;
  };
}

/** Newest first. */
export interface DropListResult {
  drops: DropItem[];
}

export interface DropDeleteParams {
  /** Drop UUID or slug. */
  idOrSlug: string;
}

/** `deleted` is false when no stored drop has that id or slug. */
export interface DropDeleteResult {
  deleted: boolean;
  id?: string;
  slug?: string;
}

/** The exact pair the drop indexes now: `previous.sha256` and `artifact.sha256`. */
export interface DropCompareParams {
  /** Drop UUID, not its slug. */
  id: string;
  baseSha256: string;
  headSha256: string;
}

export interface DropDiffLine {
  /** `note` is the "No newline at end of file" marker, not a line of either revision. */
  kind: 'context' | 'remove' | 'add' | 'note';
  /** Untrusted source text: show it as text, never as markup. */
  text: string;
}

export interface DropDiffHunk {
  baseStart: number;
  baseLines: number;
  headStart: number;
  headLines: number;
  lines: DropDiffLine[];
}

/** Why a comparison lists no lines: the budget the pair went over, or bytes that are not UTF-8. */
export type DropCompareOmission =
  | 'revision-bytes'
  | 'revision-lines'
  | 'edits'
  | 'hunk-bytes'
  | 'not-utf8';

export type DropCompareResult = {
  id: string;
  base: DropRevision;
  head: DropRevision;
} & (
  | { status: 'compared'; hunks: DropDiffHunk[] }
  | { status: 'metadata-only'; reason: DropCompareOmission }
);

export interface DropLinkTarget {
  kind: 'web' | 'deeplink';
  url: URL;
}

const DROP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DROP_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DROP_ARTIFACT_CONTENT_TYPE_SET: ReadonlySet<string> = new Set(DROP_ARTIFACT_CONTENT_TYPES);
const DROP_REVISION_CONTENT_TYPE_SET: ReadonlySet<string> = new Set(DROP_REVISION_CONTENT_TYPES);
const DROP_SOURCE_KIND_SET: ReadonlySet<string> = new Set(DROP_SOURCE_KINDS);

const DROP_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isValidDropSlug(value: string): boolean {
  return DROP_SLUG_RE.test(value);
}

export function isValidDropTag(value: string): boolean {
  return DROP_TAG_RE.test(value);
}

export function isDropSourceKind(value: string): value is DropSourceKind {
  return DROP_SOURCE_KIND_SET.has(value);
}

export function isDropRevisionContentType(value: string): value is DropRevisionContentType {
  return DROP_REVISION_CONTENT_TYPE_SET.has(value);
}

export function isDropArtifactContentType(value: string): value is DropArtifactContentType {
  return DROP_ARTIFACT_CONTENT_TYPE_SET.has(value);
}

export function dropArtifactContentTypeForFileName(
  fileName: string,
): DropArtifactContentType | undefined {
  const lower = fileName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return undefined;
  return DROP_ARTIFACT_EXTENSION_TO_CONTENT_TYPE[lower.slice(dot)];
}

export function dropArtifactShortBadge(contentType: string): 'HTML' | 'SVG' | 'MD' | 'IMG' {
  switch (contentType) {
    case 'text/html':
      return 'HTML';
    case 'image/svg+xml':
      return 'SVG';
    case 'text/markdown':
      return 'MD';
    default:
      return 'IMG';
  }
}

export type DropKindBadge = ReturnType<typeof dropArtifactShortBadge> | 'LINK' | 'TEXT';

/** Badge shown beside a drop: its artifact type, else `LINK` or `TEXT`. */
export function dropKindBadge(drop: Pick<DropItem, 'kind' | 'artifact'>): DropKindBadge {
  if (drop.kind === 'artifact' && drop.artifact)
    return dropArtifactShortBadge(drop.artifact.contentType);
  return drop.kind === 'link' ? 'LINK' : 'TEXT';
}

/**
 * Gateway-relative browser viewer route for a drop artifact (`/drops/<slug-or-id>`). A stored slug
 * shaped like an id can be another drop's id, and ids are looked up first, so it is not used.
 */
export function dropViewerPath(drop: Pick<DropItem, 'id' | 'slug'>): string {
  const key = drop.slug && !DROP_ID_RE.test(drop.slug) ? drop.slug : drop.id;
  return `/drops/${encodeURIComponent(key)}`;
}

/** Gateway-relative sandboxed raw content route for a drop artifact. */
export function dropContentPath(drop: Pick<DropItem, 'id' | 'artifact'>): string {
  return drop.artifact?.path ?? `/api/drops/${encodeURIComponent(drop.id)}/content`;
}

const FARMSLOT_DEEP_LINK_PROTOCOLS: ReadonlySet<string> = new Set(
  FARMSLOT_DEEP_LINK_SCHEMES.map((scheme) => `${scheme}:`),
);
const EXPLICIT_FARMSLOT_DEEP_LINK =
  /^farmslot(?:-dev|-development|-preview)?:\/\/\/?[a-z0-9][^\s<>"`\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u00ad\u061c\u180e\u2060-\u2069\ufeff\u3000-\u3002\u3008-\u3011\u3014\u3015\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f]*$/i;

/** True when `url` uses one of Farmslot's allowlisted deep-link schemes. */
export function isFarmslotDeepLinkUrl(url: URL): boolean {
  return FARMSLOT_DEEP_LINK_PROTOCOLS.has(url.protocol);
}

/**
 * The URL of a link drop, or undefined unless `text` is exactly one allowlisted http(s) or
 * Farmslot deep-link address (so other schemes such as javascript:, data:, file:, mailto:,
 * tel:, or intent: are never links). Explicit Farmslot deep links bypass prose punctuation
 * trimming so `encodeURIComponent` query values ending in `!` or `.` stay valid.
 */
export function dropLinkUrl(text: string): URL | undefined {
  const trimmed = text.trim();
  if (EXPLICIT_FARMSLOT_DEEP_LINK.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (isFarmslotDeepLinkUrl(url) && !url.username && !url.password && !url.port) return url;
    } catch {
      return undefined;
    }
    return undefined;
  }
  const parts = textLinkParts(trimmed);
  if (parts.length !== 1 || parts[0].href !== trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    // textLinkParts admits a few strings URL rejects (e.g. a bad port); those are plain text.
    return undefined;
  }
}

/** Classifies a single validated drop URL as an external web link or a Farmslot deep link. */
export function dropLinkTarget(text: string): DropLinkTarget | undefined {
  const url = dropLinkUrl(text);
  if (!url) return undefined;
  return {
    kind: isFarmslotDeepLinkUrl(url) ? 'deeplink' : 'web',
    url,
  };
}

/**
 * What lists call a drop: its label, slug or file title, else a link's address without its query,
 * else the first line of its text.
 */
export function dropDisplayTitle(
  drop: Pick<DropItem, 'kind' | 'text' | 'label' | 'slug' | 'title' | 'artifact'>,
): string {
  const named = drop.label?.trim() || drop.slug || drop.title?.trim();
  if (named) return named;
  const link = drop.kind === 'link' ? dropLinkTarget(drop.text) : undefined;
  if (link) {
    const { host, pathname, hash } = link.url;
    const view = link.kind === 'deeplink' ? hash.split('?')[0] : '';
    return `${host}${pathname}${view}`.replace(/\/$/, '');
  }
  const line = /\S[^\r\n]*/.exec(drop.text)?.[0].trim();
  return line?.slice(0, DROP_LABEL_MAX_LENGTH) || `${dropKindBadge(drop)} drop`;
}

/** Only the selected gateway may turn a web URL into an authenticated local lookup.
 * Omitting the gateway is for parsing keys only. Pass null if no gateway is connected. */
export function extractDropKeyFromUrl(text: string, gateway?: string | null): string | undefined {
  // `/clips/` links in older messages still open the drop in-app; the gateway serves `/drops/` only.
  const path = /^\/(?:drops|clips)\/([^/?#]+)(?:[?#].*)?$/;
  if (text.startsWith('/')) return decodedDropKey(path.exec(text)?.[1]);
  const target = dropLinkTarget(text);
  if (!target || target.url.username || target.url.password) return;
  const { url } = target;
  if (target.kind === 'web') {
    const key = path.exec(url.pathname)?.[1];
    if (!key) return;
    if (gateway !== undefined) {
      if (!gateway) return;
      try {
        if (new URL(gateway.replace(/^ws(s?):/i, 'http$1:')).origin !== url.origin) return;
      } catch {
        // A malformed gateway must never select a local drop.
        return;
      }
    }
    return decodedDropKey(key);
  }
  if (url.search) return;
  if (url.hostname === 'view' && url.pathname === '/' && /^#(?:drops|clipboard)\?/.test(url.hash)) {
    const keys = new URLSearchParams(url.hash.slice(url.hash.indexOf('?') + 1)).getAll('drop');
    return keys.length === 1 && validDropKey(keys[0]) ? keys[0] : undefined;
  }
  if (!url.hash)
    return decodedDropKey(
      path.exec(url.hostname ? '/' + url.hostname + url.pathname : url.pathname)?.[1],
    );
}

function decodedDropKey(raw?: string) {
  if (!raw) return;
  try {
    const key = decodeURIComponent(raw);
    return validDropKey(key) ? key : undefined;
  } catch {
    // Malformed percent escapes are not a viewer key.
    return;
  }
}

function validDropKey(value: string): boolean {
  return isValidDropSlug(value) || DROP_ID_RE.test(value);
}

/** Match an unformatted CLI link at a prose boundary, excluding sentence punctuation. */
export function bareDropViewLink(text: string) {
  return /^farmslot:\/\/view\/#drops\?drop=[a-z0-9][a-z0-9-]{0,63}(?=$|[\s.,;!?)\]])/.exec(
    text,
  )?.[0];
}

export function dropViewHash(key: string): string {
  return '#drops?drop=' + encodeURIComponent(key);
}
