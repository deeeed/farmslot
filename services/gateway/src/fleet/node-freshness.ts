import {
  type BuildAncestry,
  classifyNodeFreshness,
  type NodeFreshnessResult,
  type NodeRegistrationParams,
  type PeerVersionDeclaration,
} from '@farmslot/protocol';

import { resolveBuildAncestry } from '../host-services/build-ancestry.js';
import { resourceRevisions } from '../resources/revisions.js';

import { gatewayBuild, gatewayPeerVersions } from './peer-versions.js';

/** Settled answers and lookups in flight, per node..gateway SHA pair. */
const ancestry = new Map<string, BuildAncestry | Promise<void>>();
const MAX_PAIRS = 256;

/**
 * The cached ancestry of a SHA pair. A first read answers `unknown`, starts one git lookup, and
 * republishes the machine's node resource once it settles, so `nodes.list` never forks git.
 */
function cachedAncestry(machine: string, nodeSha: string, gatewaySha: string): BuildAncestry {
  const key = `${nodeSha}..${gatewaySha}`;
  const known = ancestry.get(key);
  if (typeof known === 'string') return known;
  if (!known) {
    if (ancestry.size >= MAX_PAIRS) ancestry.clear();
    ancestry.set(
      key,
      resolveBuildAncestry(nodeSha, gatewaySha)
        // A failed git spawn leaves the order unknown, as an unknown SHA does.
        .catch((): BuildAncestry => 'unknown')
        .then((answer) => {
          ancestry.set(key, answer);
          resourceRevisions.advance({ family: 'node', scope: 'farm' });
          resourceRevisions.advance({ family: 'node', nodeId: machine });
        }),
    );
  }
  return 'unknown';
}

export function connectedNodeFreshness(
  machine: string,
  node: PeerVersionDeclaration & NodeRegistrationParams & { versionMatch?: boolean },
): NodeFreshnessResult {
  return classifyNodeFreshness({
    versionMatch: node.versionMatch,
    node,
    gateway: { ...gatewayPeerVersions, ...gatewayBuild },
    ancestry: (nodeSha, gatewaySha) => cachedAncestry(machine, nodeSha, gatewaySha),
  });
}
