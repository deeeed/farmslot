import { potentiallyEligibleProof, proofAssertionSource, type ProofNode } from './assertions.js';

/** A run without a proofInferenceVersion: every UI action in a called subtree is UI proof. */
export class LegacyProofNodes extends Map<string, ProofNode> {
  runsUi(ids: readonly string[]): boolean {
    for (const [id, node] of this)
      if (
        node.action.startsWith('ui.') &&
        ids.some((root) => id === root || id.startsWith(`${root}/`))
      )
        return true;
    return false;
  }
}

/** The assertions inside a called subtree that can prove something. */
export function* childAssertions(
  id: string,
  nodes: ReadonlyMap<string, ProofNode>,
): Iterable<string> {
  for (const [childId, child] of nodes)
    if (
      childId.startsWith(`${id}/`) &&
      child.action !== 'call' &&
      potentiallyEligibleProof(childId, nodes)
    )
      yield childId;
}

/**
 * Whether a claim that declares no proof mode is proven on the UI. Follows only the qualifying
 * assertions and the observations they read, including inside calls.
 */
export function proofRunsUi(
  provingNodeIds: readonly string[],
  nodes: ReadonlyMap<string, ProofNode>,
): boolean {
  if (nodes instanceof LegacyProofNodes) return nodes.runsUi(provingNodeIds);
  const seen = new Set<string>();
  function observesUi(id: string): boolean {
    const node = nodes.get(id);
    if (!node || seen.has(id)) return false;
    seen.add(id);
    if (node.action.startsWith('ui.')) return true;
    if (node.action !== 'assert_output' && node.action !== 'state_read') return false;
    return observesUi(proofAssertionSource(id, node));
  }
  return provingNodeIds.some((id) =>
    nodes.get(id)?.action === 'call'
      ? [...childAssertions(id, nodes)].some(observesUi)
      : observesUi(id),
  );
}
