import { importRouteFromLink } from '@farmslot/protocol/surfaces/import-link';

import { viewRouteFromCompanionLink, viewRouteFromLink } from './view-links.mjs';

const ID = '[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}';
const entityLink = new RegExp(`^farmslot://(run|gate|slot)/(${ID})(?:\\?runId=(${ID}))?$`, 'i');

/** The route of a link in the scheme of this app's profile, such as `farmslot-dev://`. */
export function routeFromProfileLink(value, scheme) {
  if (typeof value !== 'string' || !value.toLowerCase().startsWith(`${scheme}:`)) return null;
  return routeFromDeepLink('farmslot:' + value.slice(scheme.length + 1));
}

/**
 * Only navigation targets are accepted, never credentials, gateways or actions. An import link opens
 * a prefilled form; the operator still presses Review, then Import.
 */
export function routeFromDeepLink(value) {
  const fullView = viewRouteFromLink(value);
  if (fullView) return fullView;
  if (typeof value !== 'string' || value.length > 4096) return null;
  const view = /^farmslot:\/\/(fleet|runs|decisions)\/?$/i.exec(value);
  if (view) return `#${view[1].toLowerCase()}`;
  const form = importRouteFromLink(value);
  if (form) return form;
  const match = entityLink.exec(value);
  if (match) {
    const [, kind, id, runId] = match;
    if (kind.toLowerCase() === 'slot') return `#slot/${id}${runId ? `?runId=${runId}` : ''}`;
    if (runId) return null;
    // The run drawer presents the run's current gate as well as its progress.
    return `#runs?run=${id}`;
  }
  return viewRouteFromCompanionLink(value);
}
