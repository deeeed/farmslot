import type { Href } from 'expo-router';

import {
  companionRouteFromViewRoute,
  viewRouteFromCompanionLink,
} from '@farmslot/protocol/surfaces/view-links';

/** The list a link shows, with the filters and selection the shared mapping keeps. */
export function sharedListRoute(
  head: 'runs' | 'terminal' | 'workers',
  params: URLSearchParams,
  isHashView: boolean,
): Href {
  const list = head === 'runs' ? '/(tabs)/runs' : '/(tabs)/workers';
  const link = `${head}?${params}`;
  const view = isHashView ? `#${link}` : viewRouteFromCompanionLink(`farmslot://${link}`);
  const [pathname, query] = companionRouteFromViewRoute(view)?.split('?') ?? [];
  return pathname === list && query && params.toString() ? `${list}?${query}` : list;
}
