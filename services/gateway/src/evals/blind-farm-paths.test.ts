import assert from 'node:assert/strict';
import test from 'node:test';

import { legacyRemoteFarmPaths, resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { blindHostRoots } from './blind-git.js';

test('blind host roots cover farm data and archives, which a trial Pi home stays out of', () => {
  const home = '/blind-host-fixture/instance';
  const layout = resolveFarmPaths({ role: 'node', home, env: {} });
  for (const paths of [layout, legacyRemoteFarmPaths({ FARMSLOT_HOME: home })]) {
    const roots = blindHostRoots(paths);
    assert.ok(roots.hostDeniedRoots?.includes(paths.home));
    assert.ok(roots.hostDeniedRoots?.includes(paths.state.runs));
  }
  const roots = blindHostRoots(layout);
  for (const denied of [
    layout.data.root,
    layout.data.runArchive,
    layout.data.runBundles,
    layout.data.taskPinsArchive,
    layout.backups,
  ])
    assert.ok(roots.hostDeniedRoots?.includes(denied), denied);
});
