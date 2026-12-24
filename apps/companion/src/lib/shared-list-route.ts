import type { Href } from 'expo-router';

import {
  companionRouteFromViewRoute,
  normalizeViewAliasRoute,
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

/** The run link a former slot recipe drawer link stands for. Without a run it stays a slot link. */
export function slotRecipeRunLink(
  slotId: string,
  params: URLSearchParams,
): { runId: string; params: URLSearchParams } | undefined {
  const route = normalizeViewAliasRoute(`#slot/${slotId}?${params}`);
  const [, runId, query] = /^#run\/([^?]+)\?(.*)$/.exec(route) ?? [];
  return runId ? { runId, params: new URLSearchParams(query) } : undefined;
}

/** The file a run link names, in the viewer a link from outside the app opens it in. */
export function sharedEvidenceRoute(runId: string, params: URLSearchParams): Href | undefined {
  // The viewer does not read this older pin, so its link opens the list of files, which does.
  if (params.has('reviewDecision')) return undefined;
  const view = new URLSearchParams(params);
  view.delete('kind'); // Said the run came from the run list.
  const [pathname, query] = companionRouteFromViewRoute(`#run/${runId}?${view}`)?.split('?') ?? [];
  if (pathname !== `/evidence/${runId}`) return undefined;
  return {
    pathname: '/evidence/[runId]',
    params: { runId, ...Object.fromEntries(new URLSearchParams(query)) },
  };
}
