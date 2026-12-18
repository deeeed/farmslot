import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeCatalogChanges } from '../resources/native-catalog-changes.js';
import { resourceRevisions } from '../resources/revisions.js';

import { connectedNodeFreshness } from './node-freshness.js';
import { gatewayBuild, gatewayPeerVersions } from './peer-versions.js';

test(
  'a settled ancestry lookup republishes the node and the Chat catalog, once per pair',
  { timeout: 10_000 },
  async (t) => {
    t.after(() => resourceRevisions.dispose());
    // Under tsx the gateway build is this checkout's HEAD; a SHA it never saw stays undecided.
    assert.ok(gatewayBuild.buildSha, 'the test runs from a git checkout');
    const node = { ...gatewayPeerVersions, versionMatch: true, buildSha: 'f'.repeat(40) };
    const key = { family: 'node' as const, nodeId: 'freshness-reader' };
    const before = resourceRevisions.revision(key);
    const settled = new Promise<void>((resolve) => {
      const unsubscribe = nativeCatalogChanges.subscribe(() => {
        unsubscribe();
        resolve();
      });
    });

    // The read never waits on git: it answers unknown and looks the pair up once in the background.
    assert.equal(connectedNodeFreshness('freshness-reader', node).freshness, 'unknown');
    await settled;
    assert.equal(resourceRevisions.revision(key), before + 1, 'the reader republished');

    // The undecided answer is cached for its retry window: no second lookup, no second notice.
    let notices = 0;
    const unsubscribe = nativeCatalogChanges.subscribe(() => notices++);
    t.after(unsubscribe);
    const again = connectedNodeFreshness('freshness-reader', node);
    assert.equal(again.freshness, 'unknown');
    assert.match(again.freshnessReason, /node fffffff, gateway/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notices, 0);
  },
);
