// clip.push / clip.list: copy-ready snippets, links, and sandboxed artifacts agents hand the farm's admins.

import {
  clipTextLinkParts,
  FARMSLOT_DEEP_LINK_SCHEMES,
  type FarmslotDeepLinkScheme,
  textLinkParts,
} from '../client-cache/text-links.js';

export { clipTextLinkParts, FARMSLOT_DEEP_LINK_SCHEMES, type FarmslotDeepLinkScheme };

/** Largest clip text in UTF-8 bytes. */
export const CLIP_TEXT_MAX_BYTES = 64 * 1024;
/** Largest clip artifact payload in raw bytes (5 MiB). */
export const CLIP_ARTIFACT_MAX_BYTES = 5 * 1024 * 1024;
export const CLIP_LABEL_MAX_LENGTH = 120;
export const CLIP_SOURCE_MAX_LENGTH = 120;
export const CLIP_TAGS_MAX_COUNT = 8;
export const CLIP_TAG_MAX_LENGTH = 32;
export const CLIP_SLUG_MAX_LENGTH = 64;
export const CLIP_FILE_NAME_MAX_LENGTH = 120;
/** Clips the gateway keeps for the farm; older unslugged clips are evicted first. */
export const CLIP_HISTORY_LIMIT = 50;
/** Query parameter carrying a short-lived HMAC grant for sandboxed clip artifact delivery. */
export const CLIP_GRANT_PARAM = '_fs_clip';

export const CLIP_ARTIFACT_CONTENT_TYPES = [
  'text/html',
  'image/svg+xml',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export type ClipArtifactContentType = (typeof CLIP_ARTIFACT_CONTENT_TYPES)[number];

export const CLIP_ARTIFACT_EXTENSION_TO_CONTENT_TYPE: Readonly<
  Record<string, ClipArtifactContentType>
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

export const CLIP_SOURCE_KINDS = ['tmux', 'copilot', 'worker', 'cli'] as const;
export type ClipSourceKind = (typeof CLIP_SOURCE_KINDS)[number];

export type ClipVisibility = 'farm' | 'public';

/** `link` clips hold exactly one http(s) or Farmslot deep-link URL in `text`; `artifact` clips attach a sandboxed file served by the gateway. */
export type ClipKind = 'text' | 'link' | 'artifact';

export interface ClipArtifact {
  contentType: ClipArtifactContentType;
  fileName?: string;
  byteLength: number;
  sha256: string;
  /** Gateway-relative authenticated content endpoint (`/api/clips/<id>/content`). */
  path: string;
}

export interface ClipArtifactPushInput {
  contentBase64: string;
  contentType: string;
  fileName?: string;
}

export interface ClipArtifactGrant {
  /** Gateway-relative sandboxed content URL with short-lived HMAC grant. */
  contentUrl: string;
  /** Gateway-relative browser viewer URL with short-lived HMAC grant. */
  viewerUrl: string;
}

export interface Clip {
  id: string;
  kind: ClipKind;
  text: string;
  label?: string;
  /** The principal that pushed it. */
  principalId: string;
  /** The session or lane that pushed it, e.g. a tmux session name. */
  source?: string;
  sourceKind?: ClipSourceKind;
  tags?: string[];
  /** Stable lowercase slug for live-updating canonical clips (e.g. `farm-board`). */
  slug?: string;
  /** Future-ready visibility scope; currently only `'farm'` is supported. */
  visibility?: ClipVisibility;
  /** Lightweight artifact metadata; raw bytes are fetched via `artifact.path`. */
  artifact?: ClipArtifact;
  createdAt: string;
  updatedAt?: string;
}

export interface ClipPushParams {
  text?: string;
  kind?: ClipKind;
  label?: string;
  source?: string;
  sourceKind?: ClipSourceKind;
  tags?: string[];
  slug?: string;
  visibility?: ClipVisibility;
  artifact?: ClipArtifactPushInput;
}

export interface ClipPushResult {
  clip: Clip;
}

/** Newest first. */
export interface ClipListResult {
  clips: Clip[];
}

export interface ClipLinkTarget {
  kind: 'web' | 'deeplink';
  url: URL;
}

const CLIP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CLIP_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CLIP_ARTIFACT_CONTENT_TYPE_SET: ReadonlySet<string> = new Set(CLIP_ARTIFACT_CONTENT_TYPES);
const CLIP_SOURCE_KIND_SET: ReadonlySet<string> = new Set(CLIP_SOURCE_KINDS);

export function isValidClipSlug(value: string): boolean {
  return CLIP_SLUG_RE.test(value);
}

export function isValidClipTag(value: string): boolean {
  return CLIP_TAG_RE.test(value);
}

export function isClipSourceKind(value: string): value is ClipSourceKind {
  return CLIP_SOURCE_KIND_SET.has(value);
}

export function isClipArtifactContentType(value: string): value is ClipArtifactContentType {
  return CLIP_ARTIFACT_CONTENT_TYPE_SET.has(value);
}

export function clipArtifactContentTypeForFileName(
  fileName: string,
): ClipArtifactContentType | undefined {
  const lower = fileName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return undefined;
  return CLIP_ARTIFACT_EXTENSION_TO_CONTENT_TYPE[lower.slice(dot)];
}

export function clipArtifactShortBadge(contentType: string): 'HTML' | 'SVG' | 'MD' | 'IMG' {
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

/** Gateway-relative browser viewer route for a clip artifact. */
export function clipViewerPath(clip: Pick<Clip, 'id' | 'slug'>): string {
  return `/clips/${encodeURIComponent(clip.slug ?? clip.id)}`;
}

/** Gateway-relative sandboxed raw content route for a clip artifact. */
export function clipContentPath(clip: Pick<Clip, 'id' | 'artifact'>): string {
  return clip.artifact?.path ?? `/api/clips/${encodeURIComponent(clip.id)}/content`;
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
 * The URL of a link clip, or undefined unless `text` is exactly one allowlisted http(s) or
 * Farmslot deep-link address (so other schemes such as javascript:, data:, file:, mailto:,
 * tel:, or intent: are never links). Explicit Farmslot deep links bypass prose punctuation
 * trimming so `encodeURIComponent` query values ending in `!` or `.` stay valid.
 */
export function clipLinkUrl(text: string): URL | undefined {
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

/** Classifies a single validated clip URL as an external web link or a Farmslot deep link. */
export function clipLinkTarget(text: string): ClipLinkTarget | undefined {
  const url = clipLinkUrl(text);
  if (!url) return undefined;
  return {
    kind: isFarmslotDeepLinkUrl(url) ? 'deeplink' : 'web',
    url,
  };
}
