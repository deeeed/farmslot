import { companionRouteFromViewRoute } from '@farmslot/protocol/surfaces/view-links';

const VIEW_LINK_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/?view(?:\/|$|#|\?)/i;

/**
 * Intercept inbound Desktop `Copy link` URLs (`farmslot://view/#...`, variant schemes, or
 * `/view/#...`) and rewrite them into their matching Companion Expo Router screen with sanitized
 * query parameters. Unknown or unshareable view links fall back to `/` without leaking params;
 * non-view deep links (native Expo paths, `/pair`, Expo Dev Client) pass through untouched.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  if (typeof path !== 'string' || !path) return '/';
  try {
    if (!VIEW_LINK_PREFIX_RE.test(path)) return path;
    return companionRouteFromViewRoute(path) ?? '/';
  } catch {
    return '/';
  }
}
