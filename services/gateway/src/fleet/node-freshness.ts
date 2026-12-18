import {
  type BuildAncestry,
  classifyNodeFreshness,
  type NodeFreshnessResult,
  type NodeRegistrationParams,
  type PeerVersionDeclaration,
} from '@farmslot/protocol';

import { resolveBuildAncestry } from '../host-services/build-ancestry.js';
import { nativeCatalogChanges } from '../resources/native-catalog-changes.js';
import { resourceRevisions } from '../resources/revisions.js';

import { getNode } from './machine-registry.js';
import { gatewayBuild, gatewayPeerVersions } from './peer-versions.js';

interface Lookup {
  /** Settled answer, or undefined while git runs. */
  answer?: BuildAncestry;
  settledAt?: number;
  /** Machines that read the pair while it was undecided: each gets its node resource republished. */
  readers: Set<string>;
}

/** Per node..gateway SHA pair, least recently read first. */
const ancestry = new Map<string, Lookup>();
/**
 * A memory bound, not a working-set size: a farm reads one pair per connected node, so only more
 * than 256 nodes on distinct builds would evict a pair still read and run git for it again.
 */
const MAX_PAIRS = 256;
/** An undecided order (git failed, or a SHA this checkout has not fetched yet) is asked again. */
const UNKNOWN_RETRY_MS = 5 * 60_000;

/** Hand each reader its settled answer: refresh it, then republish its node and the Chat catalog. */
function publishSettled(readers: readonly string[]): void {
  for (const reader of readers) refreshNodeFreshness(reader);
  resourceRevisions.advance({ family: 'node', scope: 'farm' });
  for (const reader of readers) resourceRevisions.advance({ family: 'node', nodeId: reader });
  nativeCatalogChanges.catalogChanged();
}

function evictOldestSettled(): void {
  for (const [key, lookup] of ancestry)
    if (lookup.answer !== undefined) {
      ancestry.delete(key);
      return;
    }
}

function settled(
  lookup: Lookup | undefined,
  now: number,
): lookup is Lookup & { answer: BuildAncestry } {
  if (lookup?.answer === undefined) return false;
  return lookup.answer !== 'unknown' || now - (lookup.settledAt ?? 0) < UNKNOWN_RETRY_MS;
}

/**
 * The cached ancestry of a SHA pair. A first read answers `unknown`, starts one git lookup, and
 * hands each reader the answer once it settles; an `unknown` answer is asked again after
 * UNKNOWN_RETRY_MS by re-reading its readers. Readers store the result, so `nodes.list` only reads.
 */
function cachedAncestry(machine: string, nodeSha: string, gatewaySha: string): BuildAncestry {
  const key = `${nodeSha}..${gatewaySha}`;
  const now = Date.now();
  const known = ancestry.get(key);
  if (known) ancestry.delete(key);
  if (settled(known, now)) {
    ancestry.set(key, known);
    return known.answer;
  }
  if (known && known.answer === undefined) {
    known.readers.add(machine);
    ancestry.set(key, known);
    return 'unknown';
  }
  if (ancestry.size >= MAX_PAIRS) evictOldestSettled();
  const lookup: Lookup = { readers: new Set([machine]) };
  ancestry.set(key, lookup);
  void resolveBuildAncestry(nodeSha, gatewaySha)
    // A failed git spawn leaves the order unknown, as an unknown SHA does.
    .catch((): BuildAncestry => 'unknown')
    .then((answer) => {
      Object.assign(lookup, { answer, settledAt: Date.now() });
      const readers = [...lookup.readers];
      lookup.readers.clear();
      publishSettled(readers);
      if (answer === 'unknown') setTimeout(() => publishSettled(readers), UNKNOWN_RETRY_MS).unref();
    });
  return 'unknown';
}

export function connectedNodeFreshness(
  machine: string,
  node: PeerVersionDeclaration &
    NodeRegistrationParams & { versionMatch?: boolean; compatibilityReason?: string },
): NodeFreshnessResult {
  return classifyNodeFreshness({
    versionMatch: node.versionMatch,
    compatibilityReason: node.compatibilityReason,
    node,
    gateway: { ...gatewayPeerVersions, ...gatewayBuild },
    ancestry: (nodeSha, gatewaySha) => cachedAncestry(machine, nodeSha, gatewaySha),
  });
}

/**
 * Classify a connected node and store the result on its record, where `nodes.list` and the Chat
 * catalog read it. Called when the node registers and when a lookup it waited on settles.
 */
export function refreshNodeFreshness(machine: string): NodeFreshnessResult | undefined {
  const node = getNode(machine);
  if (!node) return undefined;
  node.freshness = connectedNodeFreshness(machine, node);
  return node.freshness;
}
