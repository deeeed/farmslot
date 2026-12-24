// Links in a previewed HTML drop: the messages its frame and the page around it exchange. The frame
// has an opaque origin and any script in it can post these, so the host checks every one.
import { strictFields } from './drop-review.js';

/** On a drop's content URL: serve an HTML drop with the script that handles its links. */
export const DROP_LINKS_PARAM = 'links';
export const DROP_LINKS_MESSAGE = 'farmslot.drop-links';
export const DROP_LINKS_VERSION = 1;
const HREF_MAX_LENGTH = 4096;

/**
 * `ready` once per load of the drop, before the frame's `load` event, and `open` for a clicked link
 * that names a Command Center view: a `farmslot://` address, or the `/drops/<key>` path of the
 * frame's gateway.
 */
export type DropLinksFrameMessage = { kind: 'ready' } | { kind: 'open'; href: string };

/** The host's answer to `ready`: from now on it opens in-app links. */
export interface DropLinksHostMessage {
  type: typeof DROP_LINKS_MESSAGE;
  v: typeof DROP_LINKS_VERSION;
  kind: 'host';
  /** HTTP origin of the connected gateway, whose `/drops/` links open in the app. */
  gateway: string;
}

export function dropLinksHostMessage(gateway: string): DropLinksHostMessage {
  return { type: DROP_LINKS_MESSAGE, v: DROP_LINKS_VERSION, kind: 'host', gateway };
}

/** The content URL a preview frame loads; the plain one keeps serving the drop's exact bytes. */
export function dropLinksUrl(contentUrl: string): string {
  return `${contentUrl}${contentUrl.includes('?') ? '&' : '?'}${DROP_LINKS_PARAM}=1`;
}

export function parseDropLinksFrameMessage(data: unknown): DropLinksFrameMessage | undefined {
  const fields = strictFields(data, ['type', 'v', 'kind'], ['href']);
  if (fields?.type !== DROP_LINKS_MESSAGE || fields.v !== DROP_LINKS_VERSION) return undefined;
  const { kind, href } = fields;
  if (kind === 'ready') return 'href' in fields ? undefined : { kind };
  if (kind !== 'open' || typeof href !== 'string' || !href || href.length > HREF_MAX_LENGTH)
    return undefined;
  return { kind, href };
}
