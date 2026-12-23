import { extractDropKeyFromUrl } from '@farmslot/protocol';
import { companionRouteFromViewRoute } from '@farmslot/protocol/surfaces/view-links';

import { noteSettingsLinkOpened } from '../features/settings/settings-link-store';

const SETTINGS_PATH_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/?(?:\(tabs\)\/)?settings\?/i;
const HOME_VIEW_RE = /#\/?home(?:$|\?)/i;
const VIEW_LINK_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?\/?view(?:\/|$|#|\?)/i;

function openPath(path: string): string {
  if (SETTINGS_PATH_RE.test(path)) noteSettingsLinkOpened();
  return path;
}

/**
 * Intercept inbound Desktop `Copy link` URLs (`farmslot://view/#...`, variant schemes, or
 * `/view/#...`) and rewrite them into their matching Companion Expo Router screen with sanitized
 * query parameters. Unknown or unshareable view links fall back to `/` without leaking params;
 * non-view deep links (native Expo paths, `/pair`, Expo Dev Client) pass through untouched.
 */
export function redirectSystemPath({
  path,
}: {
  path: string;
  initial: boolean;
}): string | Promise<string> {
  if (typeof path !== 'string' || !path) return '/';
  try {
    if (/^https?:\/\//i.test(path) && extractDropKeyFromUrl(path)) {
      return import('../store/connection').then(({ useConnectionStore }) => {
        const drop = extractDropKeyFromUrl(path, useConnectionStore.getState().gatewayUrl);
        return drop ? '/drops?drop=' + encodeURIComponent(drop) : path;
      });
    }
    if (!VIEW_LINK_PREFIX_RE.test(path)) {
      const drop = extractDropKeyFromUrl(path, null);
      return drop ? '/drops?drop=' + encodeURIComponent(drop) : openPath(path);
    }
    // The shared map still sends Command Center's Home to the Fleet tab, from before Companion had one.
    const route = companionRouteFromViewRoute(path) ?? '/';
    return openPath(
      HOME_VIEW_RE.test(path) ? route.replace(/^\/\(tabs\)\/fleet/, '/(tabs)/home') : route,
    );
  } catch {
    return '/';
  }
}
