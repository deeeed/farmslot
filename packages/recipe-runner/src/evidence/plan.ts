import {
  normalizeRecipeClaimId,
  normalizeRecipeRef,
  type RecipeClaimDeclaration,
  validateRecipeClaimDeclarations,
} from '@farmslot/protocol';

import {
  collectProofNodes,
  isEvidenceAttachment,
  isProofObservation,
  isTargetLivenessCheck,
  potentiallyEligibleProof,
  proofAssertionSource,
  type ProofDocument,
  type ProofNode,
  WAIT_PROOF_RULE,
} from './assertions.js';
import { childAssertions, proofRunsUi } from './proof-mode.js';

export interface RecipeEvidencePlan {
  declarations: RecipeClaimDeclaration[];
  nodes: Map<string, ProofNode>;
}

/** Two declarations of one claim agree on its text, kind and, when both state one, proof mode. */
export function recipeClaimDeclarationsConflict(
  previous: RecipeClaimDeclaration,
  claim: RecipeClaimDeclaration,
): boolean {
  return (
    previous.claim !== claim.claim ||
    (previous.kind ?? 'acceptance') !== (claim.kind ?? 'acceptance') ||
    Boolean(previous.proofMode && claim.proofMode && previous.proofMode !== claim.proofMode)
  );
}

/**
 * The resolved call path is the identity, even when the same library is called twice.
 * A saved package passes its recordedProofRule, so a recording is never refused for a rule it
 * predates.
 */
export function planRecipeEvidence(
  root: ProofDocument,
  documents: ReadonlyMap<string, ProofDocument>,
  registered?: readonly RecipeClaimDeclaration[],
  proofRule?: unknown,
): RecipeEvidencePlan {
  const nodes = collectProofNodes(root, documents, proofRule);
  const declarations = new Map<string, RecipeClaimDeclaration>();
  const register = (claim: RecipeClaimDeclaration, taskProjection = false) => {
    const previous = declarations.get(claim.id);
    if (previous && !taskProjection) throw new Error(`Duplicate qualified claim ${claim.id}.`);
    if (previous && recipeClaimDeclarationsConflict(previous, claim))
      throw new Error(`Conflicting claim declaration ${claim.id}.`);
    declarations.set(claim.id, { ...previous, ...claim });
  };
  if (registered) {
    const validation = validateRecipeClaimDeclarations(registered);
    if (validation.status !== 'valid')
      throw new Error(validation.findings.map((finding) => finding.message).join('\n'));
  }
  const taskClaims = new Map(registered?.map((claim) => [normalizeRecipeClaimId(claim.id), claim]));
  for (const claim of taskClaims.values())
    register({ ...claim, id: normalizeRecipeClaimId(claim.id) });
  function visit(
    document: ProofDocument,
    prefix = '',
    bindings: Readonly<Record<string, string>> = {},
  ): void {
    const local = (document.proofTargets ?? []) as RecipeClaimDeclaration[];
    const validation = validateRecipeClaimDeclarations(local);
    if (validation.status !== 'valid')
      throw new Error(validation.findings.map((finding) => finding.message).join('\n'));
    const ids = new Map(
      local.map((claim) => {
        const id = normalizeRecipeClaimId(claim.id);
        return [id, bindings[id] ?? `${prefix}${id}`];
      }),
    );
    for (const id of Object.keys(bindings))
      if (!ids.has(id)) throw new Error(`Unknown child claim binding ${prefix}${id}.`);
    for (const claim of local) {
      const id = ids.get(normalizeRecipeClaimId(claim.id))!;
      const bound = bindings[normalizeRecipeClaimId(claim.id)];
      const task = !prefix ? taskClaims.get(id) : undefined;
      if (!prefix && registered && (claim.kind ?? 'acceptance') === 'acceptance' && !task)
        throw new Error(`Claim ${id} is not registered by the task.`);
      if (task && task.claim !== claim.claim)
        throw new Error(
          `Claim ${id} conflicts with the task expectation.\n` +
            `- Registered: ${JSON.stringify(task.claim)}\n` +
            `+ Supplied: ${JSON.stringify(claim.claim)}`,
        );
      if (!bound)
        register(
          {
            ...claim,
            id,
            ...(claim.parentId
              ? { parentId: ids.get(normalizeRecipeClaimId(claim.parentId))! }
              : {}),
          },
          Boolean(task),
        );
      else if (!declarations.has(bound)) throw new Error(`Unknown parent claim binding ${bound}.`);
    }
    for (const [localId, node] of Object.entries(document.workflow.nodes)) {
      const id = prefix + localId;
      const qualified = nodes.get(id);
      if (!qualified) continue;
      qualified.captureClaimBindings = Object.fromEntries([
        ...ids,
        ...(!prefix ? [...taskClaims.keys()].map((key) => [key, key] as const) : []),
      ]);
      qualified.proves = node.proves?.map((claim) => {
        const mapped = ids.get(normalizeRecipeClaimId(claim));
        if (!mapped) throw new Error(`Unknown claim ${claim} at ${id}.`);
        return mapped;
      });
      if (node.action !== 'call' || !node.ref) continue;
      const child = documents.get(normalizeRecipeRef(node.ref));
      if (!child) throw new Error(`Missing resolved recipe ${node.ref}.`);
      const raw = node.claimBindings as Record<string, string> | undefined;
      const childBindings = Object.fromEntries(
        Object.entries(raw ?? {}).map(([childId, parentId]) => {
          const parent = ids.get(normalizeRecipeClaimId(parentId));
          if (!parent) throw new Error(`Unknown claim binding ${parentId} at ${id}.`);
          return [normalizeRecipeClaimId(childId), parent];
        }),
      );
      visit(child, `${id}/`, childBindings);
    }
  }
  visit(root);
  for (const [id, node] of nodes)
    for (const claim of node.proves ?? [])
      if (declarations.get(claim)?.proofMode === 'review')
        throw new Error(`Node ${id} proves review claim ${claim}; only the code review checks it.`);
  for (const [id, node] of nodes)
    if (node.proves?.length && !isEvidenceAttachment(node) && !potentiallyEligibleProof(id, nodes))
      throw new Error(
        `Node ${id} declares proof without an observation-bound expectation.${
          node.action === 'ui.wait_for' || node.action === 'call' ? ` ${WAIT_PROOF_RULE}` : ''
        }`,
      );
  assertAttachmentsAreBacked(nodes, [...declarations.values()]);
  // An unversioned run was planned without this check, so its recording must still open.
  if (proofRule !== 0) assertStateProofIsDeclared(root, taskClaims, nodes);
  return { declarations: [...declarations.values()], nodes };
}

/** A task's state requirement cannot supply the recipe's missing declaration for UI proof. */
function assertStateProofIsDeclared(
  root: ProofDocument,
  taskClaims: ReadonlyMap<string, RecipeClaimDeclaration>,
  nodes: ReadonlyMap<string, ProofNode>,
): void {
  for (const target of (root.proofTargets ?? []) as RecipeClaimDeclaration[]) {
    const id = normalizeRecipeClaimId(target.id);
    if (target.proofMode !== undefined || taskClaims.get(id)?.proofMode !== 'state') continue;
    const proving = [...nodes].filter(
      ([, node]) => !isEvidenceAttachment(node) && node.proves?.includes(id),
    );
    if (
      proofRunsUi(
        proving.map(([key]) => key),
        nodes,
      )
    )
      throw new Error(
        `Claim ${id} requires state proof, but the recipe infers visual proof. Bind a state assertion or explicitly declare state for a concrete text, value or presence check.`,
      );
  }
}

/**
 * ADR-083: `index_artifacts` with `proves` files the stills and recordings it indexes under those
 * claims. It proves nothing itself, so each claim it names, or one of that claim's child claims,
 * needs a node with an observation-bound expectation of its own.
 */
function assertAttachmentsAreBacked(
  nodes: ReadonlyMap<string, ProofNode>,
  declarations: readonly RecipeClaimDeclaration[],
): void {
  const proven = new Set<string>();
  for (const [id, node] of nodes)
    if (!isEvidenceAttachment(node) && potentiallyEligibleProof(id, nodes))
      for (const claim of node.proves ?? []) proven.add(claim);
  // A parent's verdict is its children's, so a proven child backs media filed under the parent.
  for (let grew = true; grew; ) {
    grew = false;
    for (const claim of declarations)
      if (claim.parentId && proven.has(claim.id) && !proven.has(claim.parentId)) {
        proven.add(claim.parentId);
        grew = true;
      }
  }
  for (const [id, node] of nodes)
    if (isEvidenceAttachment(node))
      for (const claim of node.proves ?? [])
        if (!proven.has(claim))
          throw new Error(
            `Node ${id} attaches evidence to claim ${claim}, which no observation-bound expectation proves.`,
          );
}

/** Built-in observations that never appear on the app's recording. */
const isOffScreenObservation = (action: string) =>
  action === 'command' || action === 'watch_logs' || isTargetLivenessCheck(action);

/** The claim and every claim below it: a parent's verdict is its children's. */
function claimFamily(plan: RecipeEvidencePlan, id: string): Set<string> {
  const claims = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const child of plan.declarations)
      if (child.parentId && claims.has(child.parentId) && !claims.has(child.id)) {
        claims.add(child.id);
        grew = true;
      }
  }
  return claims;
}

function provingNodes(plan: RecipeEvidencePlan, claims: ReadonlySet<string>): string[] {
  return [...plan.nodes]
    .filter(
      ([, node]) =>
        !isEvidenceAttachment(node) && node.proves?.some((proved) => claims.has(proved)),
    )
    .map(([id]) => id);
}

/** Checked before a run only: re-deriving an existing recording must not refuse it. */
export function assertClaimsObserveBehavior(plan: RecipeEvidencePlan): void {
  assertClaimsExceedLiveness(plan);
  assertVisualClaimsObserveUi(plan);
}

/**
 * `app.status` answers whether the app is up, so a claim whose every assertion reads it has no
 * proof of the feature. A child claim's proof does not cover its parent's own check, which the
 * verdict requires too. Follows only the qualifying assertions: an unasserted UI step beside the
 * status read, inside a call or not, backs nothing.
 */
function assertClaimsExceedLiveness(plan: RecipeEvidencePlan): void {
  const readsLiveness = (id: string): boolean => {
    const seen = new Set<string>();
    let node = plan.nodes.get(id);
    for (let current = id; node && !seen.has(current); node = plan.nodes.get(current)) {
      if (node.action !== 'assert_output' && node.action !== 'state_read')
        return isTargetLivenessCheck(node.action);
      seen.add(current);
      current = proofAssertionSource(current, node);
    }
    // A source planning cannot resolve is classified from the trace when claims are derived.
    return false;
  };
  const refused = plan.declarations.filter((claim) => {
    const assertions = provingNodes(plan, new Set([claim.id])).flatMap((id) =>
      plan.nodes.get(id)?.action === 'call' ? [...childAssertions(id, plan.nodes)] : [id],
    );
    return assertions.length > 0 && assertions.every(readsLiveness);
  });
  if (refused.length)
    throw new Error(
      `Only app.status backs these claims, and it shows that the app is running, not what it does: ${refused.map((claim) => claim.id).join(', ')}. Assert the behavior each claim describes, or record the claim as unverified with the real blocker.`,
    );
}

/**
 * A visual or mixed claim is judged on the recording. One whose proof rests only on shell output,
 * file or log checks and app.status can never be confirmed there, so the gate would refuse it
 * after the run: it is refused here instead, before anything runs. The closure is every node the
 * claim's proof can rest on: the proving nodes of the claim and of its child claims, what they
 * call, and the sources they assert or re-read. Control and assertion nodes observe nothing
 * themselves. Any other observation, including an adapter's own app or UI query, keeps the
 * declared mode.
 */
export function assertVisualClaimsObserveUi(plan: RecipeEvidencePlan): void {
  const refused: string[] = [];
  for (const claim of plan.declarations) {
    if (claim.proofMode !== 'visual' && claim.proofMode !== 'mixed') continue;
    const closure = new Set<string>();
    const add = (id: string) => {
      if (closure.has(id)) return;
      closure.add(id);
      const node = plan.nodes.get(id);
      if (node?.action === 'call')
        for (const child of plan.nodes.keys()) if (child.startsWith(`${id}/`)) add(child);
      if (node?.action === 'assert_output' || node?.action === 'state_read')
        add(proofAssertionSource(id, node));
    };
    for (const id of provingNodes(plan, claimFamily(plan, claim.id))) add(id);
    // A claim nothing proves is reported as missing by claim derivation, not here.
    if (!closure.size) continue;
    const onScreen = [...closure].some((id) => {
      const node = plan.nodes.get(id);
      // An unresolved source (a state_read nothing checks at plan time) never refuses here.
      if (!node) return true;
      if (node.action.startsWith('ui.')) return true;
      return (
        isProofObservation(node.action) &&
        node.action !== 'state_read' &&
        !isOffScreenObservation(node.action)
      );
    });
    if (!onScreen) refused.push(`${claim.id} (${claim.proofMode})`);
  }
  if (refused.length)
    throw new Error(
      `Only shell commands, file or log checks and app.status prove these visual or mixed claims, so the recording cannot show them: ${refused.join(', ')}. Prove each with a UI observation (ui.wait_for, or assert_output on a UI query). If the UI cannot be reached, record the claim as unverified with the real blocker.`,
    );
}
