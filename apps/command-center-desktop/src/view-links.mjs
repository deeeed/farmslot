import {
  companionRouteFromViewRoute,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  sanitizeShareableViewRoute,
  validViewRoute,
  viewLinkFromRoute,
  viewRouteFromCompanionLink,
  viewRouteFromLink,
} from '@farmslot/protocol/surfaces/view-links';

import { isAppPage, isUiPage } from './security.mjs';

export {
  companionRouteFromViewRoute,
  PRIVATE_VIEW_QUERY_PARAMETERS,
  sanitizeShareableViewRoute,
  validViewRoute,
  viewLinkFromRoute,
  viewRouteFromCompanionLink,
  viewRouteFromLink,
};

export function desktopViewLinkFromUrl(url, origin, developmentUrl = null, scheme = 'farmslot') {
  if (!url || !isUiPage(url, origin, developmentUrl)) return null;
  const route = sanitizeShareableViewRoute(new URL(url).hash || '#fleet', {
    allowUnknownSafeParams: true,
  });
  return route ? `${scheme}://view/${route}` : null;
}

export function resolveCopyCurrentViewLink(
  url,
  origin,
  developmentUrl = null,
  scheme = 'farmslot',
) {
  if (!url || !isAppPage(url, origin, developmentUrl)) {
    throw new Error('The current Farmslot view is not available to copy.');
  }
  if (!isUiPage(url, origin, developmentUrl)) {
    throw new Error('Copy link is only available on Command Center views.');
  }
  const link = desktopViewLinkFromUrl(url, origin, developmentUrl, scheme);
  if (!link) {
    throw new Error('This view contains URL parameters that cannot be shared.');
  }
  return link;
}
