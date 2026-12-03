// clip.push / clip.list: copy-ready snippets agents hand the farm's admins.

import {
  clipTextLinkParts,
  FARMSLOT_DEEP_LINK_SCHEMES,
  type FarmslotDeepLinkScheme,
  textLinkParts,
} from '../client-cache/text-links.js';

export { clipTextLinkParts, FARMSLOT_DEEP_LINK_SCHEMES, type FarmslotDeepLinkScheme };

/** Largest clip text in UTF-8 bytes. */
export const CLIP_TEXT_MAX_BYTES = 64 * 1024;
export const CLIP_LABEL_MAX_LENGTH = 120;
export const CLIP_SOURCE_MAX_LENGTH = 120;
/** Clips the gateway keeps for the farm; older ones are dropped. */
export const CLIP_HISTORY_LIMIT = 20;

/** `link` clips hold exactly one http(s) or Farmslot deep-link URL in `text`. */
export type ClipKind = 'text' | 'link';

export interface Clip {
  id: string;
  kind: ClipKind;
  text: string;
  label?: string;
  /** The principal that pushed it. */
  principalId: string;
  /** The session that pushed it, e.g. a tmux session name. */
  source?: string;
  createdAt: string;
}

export interface ClipPushParams {
  text: string;
  kind?: ClipKind;
  label?: string;
  source?: string;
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
