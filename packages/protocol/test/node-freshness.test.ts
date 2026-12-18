import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAge,
  type BuildAncestry,
  classifyNodeFreshness,
  describeBuild,
  nodeDriftDetail,
  type NodeFreshnessInput,
  nodeNeedsRefresh,
} from '../src/node-freshness.js';

const GATEWAY_SHA = 'b'.repeat(40);
const NODE_SHA = 'a'.repeat(40);

const input = (
  node: NodeFreshnessInput['node'],
  options: Partial<Omit<NodeFreshnessInput, 'node'>> = {},
): NodeFreshnessInput => ({
  gateway: { protocolVersion: '0.97.0', runtimeVersion: '0.54.0', buildSha: GATEWAY_SHA },
  node,
  ...options,
});

const same = { protocolVersion: '0.97.0', runtimeVersion: '0.54.0' };
const classify = (...args: Parameters<typeof input>) => classifyNodeFreshness(input(...args));

test('a semver lag on protocol or runtime is behind, and a lead is ahead', () => {
  // The 2026-12-18 macwork case: compatible by floors, one release behind on both.
  const lag = classify({ protocolVersion: '0.96.0', runtimeVersion: '0.53.0', buildSha: NODE_SHA });
  assert.equal(lag.freshness, 'behind');
  assert.match(lag.freshnessReason, /protocol 0\.96\.0 vs gateway 0\.97\.0/);
  assert.match(lag.freshnessReason, /runtime 0\.53\.0 vs gateway 0\.54\.0/);
  assert.equal(classify({ ...same, runtimeVersion: '0.53.9' }).freshness, 'behind');
  assert.equal(classify({ ...same, protocolVersion: '0.98.0' }).freshness, 'ahead');
  assert.equal(classify({ ...same, runtimeVersion: '1.0.0' }).freshness, 'ahead');
  // A lag on one side outranks a lead on the other: the node still misses gateway code.
  assert.equal(
    classify({ protocolVersion: '0.98.0', runtimeVersion: '0.53.0' }).freshness,
    'behind',
  );
});

test('a broken floor is incompatible before any release or SHA comparison', () => {
  for (const node of [
    { ...same, buildSha: GATEWAY_SHA },
    { protocolVersion: '0.50.0', runtimeVersion: '0.40.0' },
  ])
    assert.equal(classify(node, { versionMatch: false }).freshness, 'incompatible');
  // The gateway's own reason names the side below which minimum.
  const reason = 'node fixture runtime 0.40.0 is below the gateway minimum 0.42.0';
  assert.equal(
    classify(same, { versionMatch: false, compatibilityReason: reason }).freshnessReason,
    reason,
  );
  // Unverified (`undefined`) is not a break.
  assert.equal(classify({ ...same, buildSha: GATEWAY_SHA }).freshness, 'current');
});

test('same releases compare build SHAs through the cached ancestry answer', () => {
  const answers: Array<[BuildAncestry, string]> = [
    ['ancestor', 'behind'],
    ['diverged', 'behind'],
    ['descendant', 'ahead'],
    ['unknown', 'unknown'],
  ];
  for (const [ancestry, freshness] of answers) {
    const asked: string[][] = [];
    const result = classify(
      { ...same, buildSha: NODE_SHA },
      {
        ancestry: (nodeSha, gatewaySha) => {
          asked.push([nodeSha, gatewaySha]);
          return ancestry;
        },
      },
    );
    assert.equal(result.freshness, freshness, ancestry);
    assert.deepEqual(asked, [[NODE_SHA, GATEWAY_SHA]]);
    assert.match(result.freshnessReason, /node aaaaaaa, gateway bbbbbbb/);
  }
  // No ancestry reader (pending lookup) leaves the order unknown.
  assert.equal(classify({ ...same, buildSha: NODE_SHA }).freshness, 'unknown');
});

test('matching SHAs or npm release parity are current; a missing node SHA is unknown', () => {
  const never = () => assert.fail('equal or missing SHAs never ask git');
  assert.equal(
    classify({ ...same, buildSha: GATEWAY_SHA }, { ancestry: never }).freshness,
    'current',
  );
  const npm = classifyNodeFreshness({
    node: same,
    gateway: same,
    ancestry: never,
  });
  assert.equal(npm.freshness, 'current');
  assert.match(npm.freshnessReason, /published release/);
  const unknown = classify(same, { ancestry: never });
  assert.equal(unknown.freshness, 'unknown');
  assert.match(unknown.freshnessReason, /node reports no build SHA/);
  assert.equal(
    classifyNodeFreshness({ node: { ...same, buildSha: NODE_SHA }, gateway: same, ancestry: never })
      .freshness,
    'unknown',
  );
  // A legacy node with no runtime release is never green, even with no SHA on either side.
  const legacy = classifyNodeFreshness({
    node: { protocolVersion: '0.97.0' },
    gateway: same,
    ancestry: never,
  });
  assert.equal(legacy.freshness, 'unknown');
  assert.match(legacy.freshnessReason, /No comparable runtime release/);
});

test('native host skew needs a refresh without changing the build freshness', () => {
  assert.equal(nodeNeedsRefresh({ freshness: 'current', nativeHostSkew: true }), true);
  assert.equal(nodeNeedsRefresh({ freshness: 'current' }), false);
  assert.equal(nodeNeedsRefresh({ freshness: 'ahead' }), false);
  assert.equal(nodeNeedsRefresh({ freshness: 'unknown' }), false);
  assert.equal(nodeNeedsRefresh({ freshness: 'behind' }), true);
  assert.equal(nodeNeedsRefresh({ freshness: 'incompatible' }), true);
  const now = Date.parse('2026-12-18T12:00:00Z');
  const detail = nodeDriftDetail(
    'macwork',
    {
      protocolVersion: '0.96.0',
      runtimeVersion: '0.53.0',
      buildSha: NODE_SHA,
      builtAt: '2026-12-13T12:00:00Z',
      freshness: 'behind',
      freshnessReason: 'Node protocol 0.96.0 vs gateway 0.97.0.',
      nativeHostSkew: true,
      nativeHostRuntimeVersion: '0.52.0',
    },
    { protocolVersion: '0.97.0', runtimeVersion: '0.54.0', buildSha: GATEWAY_SHA },
    now,
  );
  assert.deepEqual(detail.split('\n'), [
    'Node protocol 0.96.0 vs gateway 0.97.0.',
    'Node macwork: protocol 0.96.0 / runtime 0.53.0 · build aaaaaaa · 5d ago',
    'Gateway: protocol 0.97.0 / runtime 0.54.0 · build bbbbbbb',
    'Native host still runs runtime 0.52.0; it refreshes when its sessions go idle.',
    'Update: bash scripts/deploy-node.sh macwork',
  ]);
});

test('build age and description format the reported provenance', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  assert.equal(buildAge('2026-12-18T11:48:00Z', now), '12m');
  assert.equal(buildAge('2026-12-17T09:00:00Z', now), '27h');
  assert.equal(buildAge('2026-12-13T12:00:00Z', now), '5d');
  assert.equal(buildAge('not a date', now), undefined);
  assert.equal(describeBuild({}, now), undefined);
  assert.equal(describeBuild({ builtAt: '2026-12-18T11:00:00Z' }, now), '1h ago');
});
