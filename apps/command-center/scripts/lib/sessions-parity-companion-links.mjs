// The links prove-sessions-parity.mjs expects Companion to open and share back.
import assert from 'node:assert/strict';

import {
  companionRouteFromViewRoute,
  viewRouteFromCompanionLink,
} from '@farmslot/protocol/surfaces/view-links';

export const linkQuery = (hash) => {
  const params = new URLSearchParams(hash.split('?')[1] ?? '');
  return Object.fromEntries([...params.keys()].map((key) => [key, params.getAll(key).join()]));
};

/** The link mapping only, both ways: Companion's own screens are not opened here. */
export function companionLinkMapping({ failed, familyRoot }) {
  const trips = [
    [
      '#runs?runsTab=all&flow=fix-bug&sort=oldest',
      '/(tabs)/runs?runsTab=all&flow=fix-bug&sort=oldest',
      '#terminal?kind=run&runsTab=all&flow=fix-bug&sort=oldest',
    ],
    [
      `#runs?runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
      `/(tabs)/runs?runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
      `#terminal?kind=run&runsTab=all&family=${familyRoot}&lane=production&status=failed&q=deploy`,
    ],
    [
      '#runs?runsTab=history&sort=project-desc',
      '/(tabs)/runs?runsTab=history&sort=project-desc',
      '#terminal?kind=run&runsTab=history&sort=project-desc',
    ],
    [
      '#sessions?kind=run&tag=parity',
      '/(tabs)/runs?tag=parity&runsTab=all',
      '#terminal?kind=run&tag=parity&runsTab=all',
    ],
    [
      `#runs?run=${failed}`,
      `/workspace/run/${failed}/evidence`,
      `#run/${failed}?panel=evidence&tab=evidence`,
    ],
    [
      `#run/${failed}?artifactRun=${failed}&artifact=artifacts/a.mp4&artifactTrace=7`,
      `/evidence/${failed}?evidence=artifacts%2Fa.mp4&recipeRun=decision-evidence&artifactTrace=7`,
      `#run/${failed}?panel=evidence&tab=evidence&artifactRun=${failed}&artifact=artifacts/a.mp4&artifactTrace=7`,
    ],
    [
      `#run/${failed}?tab=timeline`,
      `/workspace/run/${failed}/timeline`,
      `#run/${failed}?panel=timeline`,
    ],
    [`#family/${familyRoot}`, `/family/${familyRoot}`, `#family/${familyRoot}`],
    ['#sessions/proof-1', '/workspace/slot/proof-1/terminal', '#terminal/proof-1'],
    // No phone screen shows several panes: Sessions opens, and the link keeps the layout.
    [
      '#sessions?nativePanes=local:c1&nativePanes=local:c2',
      '/(tabs)/workers?nativePanes=local%3Ac1&nativePanes=local%3Ac2',
      '#terminal?nativePanes=local:c1&nativePanes=local:c2',
    ],
    [
      '#sessions?kind=run&sessionQuery=deploy&sessionGroup=project',
      '/(tabs)/workers?kind=run&sessionQuery=deploy&sessionGroup=project&facet=runs',
      '#terminal?kind=run&sessionQuery=deploy&sessionGroup=project&facet=runs',
    ],
    [
      '#sessions?sel=run:r1',
      '/(tabs)/workers?sel=run%3Ar1&facet=all',
      '#terminal?sel=run:r1&facet=all',
    ],
    [
      '#sessions?facet=runs&sessionGroup=flat&sel=run:r1&pane=pipeline',
      '/(tabs)/workers?facet=runs&sessionGroup=flat&sel=run%3Ar1&pane=pipeline',
      '#terminal?facet=runs&sessionGroup=flat&sel=run:r1&pane=pipeline',
    ],
  ];
  return trips.map(([view, companion, back]) => {
    assert.equal(companionRouteFromViewRoute(view), companion, view);
    // A link outside the app names the screen, not the router's tab group.
    const returned = viewRouteFromCompanionLink(
      `farmslot://${companion.replace(/^\/(\(tabs\)\/)?/, '')}`,
    );
    assert.equal(returned?.split('?')[0], back.split('?')[0], companion);
    assert.deepEqual(linkQuery(returned), linkQuery(back), companion);
    return { view, companion, returned };
  });
}
