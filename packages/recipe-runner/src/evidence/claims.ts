import {
  digestRecipeDocument,
  isRecipeVisualCaptureAction,
  isReviewableMediaFile,
  normalizeRecipeClaimId,
  type QualifiedRecipeVisualJudgment,
  type RecipeArtifactManifestEntry,
  type RecipeClaimDeclaration,
  type RecipeClaimEvidence,
  type RecipeClaimVerdict,
  type RecipeRecordingTimelineDocument,
  type RecipeVisualJudgment,
  type RecordedEvidenceState,
  type RecordingSegmentRef,
  validateRecipeClaimDeclarations,
  validVisualJudgmentReason,
  weakestEvidenceClass,
} from '@farmslot/protocol';

import { reachableNodes } from '../core/graph.js';

import {
  captureClaimId,
  executedProofIndices,
  isEvidenceAttachment,
  PROOF_INFERENCE_VERSION,
  type ProofNode,
  type ProofTraceEntry,
  qualifyProofNodeRef,
  requiresEvidenceClassRule,
} from './assertions.js';
import { deriveEvidenceClass } from './evidence-class.js';
import { occurrenceRecordingCoverage } from './moments.js';
import { proofRunsUi } from './proof-mode.js';

export interface DeriveRecipeClaimsInput {
  recipeRunId: string;
  declarations: readonly RecipeClaimDeclaration[];
  nodes: ReadonlyMap<string, ProofNode>;
  trace: readonly ProofTraceEntry[];
  artifacts: readonly RecipeArtifactManifestEntry[];
  segments: readonly RecordingSegmentRef[];
  /** The ledger's recording state; only an unsupported target lets a screenshot stand in for video. */
  recordingStatus?: RecordedEvidenceState['status'];
  recordingReason?: string;
  /** The provider's own declaration, retained with the run's inputs. */
  recordingUnsupportedReason?: string;
  timelines?: ReadonlyMap<string, RecipeRecordingTimelineDocument>;
  judgments?: readonly RecipeVisualJudgment[];
  /** Gateway review authority: the publication review certifies the package head. */
  codeReviewCertified?: boolean;
  /** The rule a saved package recorded; a run in progress uses the current one. */
  proofRule?: unknown;
}

const parentVerdictOrder: readonly RecipeClaimVerdict[] = [
  'failed',
  'missing',
  'weak',
  'awaiting-review',
  'untestable',
];

/** Diagnostic only: eligibility remains owned by executedProofIndices. */
function unboundJsonEvidenceNotes(
  input: DeriveRecipeClaimsInput,
  excluded: ReadonlySet<string>,
): Map<string, string> {
  const executed = new Set(
    input.trace
      .filter((entry) => entry.action === 'assert_json')
      .map((entry) => entry.nodeId ?? entry.id),
  );
  if (!executed.size) return new Map();
  const categories = new Map<string, Set<string>>();
  for (const artifact of input.artifacts) {
    const values = categories.get(artifact.path) ?? new Set<string>();
    values.add(artifact.category ?? 'unset');
    categories.set(artifact.path, values);
  }
  const notes = new Map<string, string>();
  for (const [id, node] of input.nodes) {
    if (
      node.action !== 'assert_json' ||
      typeof node.path !== 'string' ||
      excluded.has(id) ||
      !executed.has(id)
    )
      continue;
    const found = categories.get(node.path);
    if (found?.has('proof')) continue;
    const detail = found
      ? `indexed categories: ${[...found].map((category) => JSON.stringify(category)).join(', ')}`
      : 'not indexed at that literal path';
    notes.set(
      id,
      `Node ${JSON.stringify(id)} (assert_json), literal path ${JSON.stringify(node.path)}: requires an indexed artifact with category "proof"; ${detail}.`,
    );
  }
  return notes;
}

/** Successful actions/captures are evidence, never the assertion that proves a claim. */
export function deriveRecipeClaims(
  input: DeriveRecipeClaimsInput,
  qualifiedJudgments: readonly QualifiedRecipeVisualJudgment[] = [],
): RecipeClaimEvidence[] {
  const validation = validateRecipeClaimDeclarations(input.declarations);
  if (validation.status !== 'valid')
    throw new Error(validation.findings.map((finding) => finding.message).join('\n'));
  const excluded = unselectedProofNodes(input.nodes, input.trace);
  let unboundEvidence: Map<string, string> | undefined;
  const missingNote = (recipeNodes: readonly string[], executed: boolean) =>
    missingProofNote(
      executed
        ? 'Only app.status backs this claim, which shows that the app is running, not what it does.'
        : 'A required executed expectation is missing.',
      recipeNodes,
      input.nodes,
      (unboundEvidence ??= unboundJsonEvidenceNotes(input, excluded)),
    );
  const claims = input.declarations.map((declaration): RecipeClaimEvidence => {
    const id = normalizeRecipeClaimId(declaration.id);
    const { recipeNodes, attachments } = claimNodes(input.nodes, excluded, id);
    const indices = requiredProofIndices(input, recipeNodes);
    const assertionIndices = [
      ...new Set(indices.filter((index): index is number => index !== null)),
    ];
    const uiProof =
      assertionIndices.some((index) => input.trace[index]?.action.startsWith('ui.')) ||
      proofRunsUi(recipeNodes, input.nodes);
    const proofMode = declaration.proofMode ?? (uiProof ? 'visual' : 'state');
    const evidenceClass =
      proofMode === 'review' ? undefined : deriveEvidenceClass(indices, input.nodes, input.trace);
    const momentData = assertionIndices.map((traceIndex) => ({
      traceIndex,
      ...occurrenceRecordingCoverage(traceIndex, input.segments, input.timelines),
    }));
    const timing =
      !input.segments.length || momentData.some((moment) => moment.timing === 'outside-recording')
        ? 'outside-recording'
        : momentData.some((moment) => moment.timing === 'untimed')
          ? 'untimed'
          : 'measured';
    const evidence = claimEvidenceFiles(
      input,
      new Set(momentData.flatMap((moment) => moment.segments.map((segment) => segment.videoPath))),
      new Set([
        ...recipeNodes,
        ...attachments,
        ...assertionIndices.map((index) => input.trace[index]?.nodeId ?? input.trace[index]?.id),
      ]),
      recipeNodes,
      id,
    );
    const own = { recipeNodes, indices, evidence };
    let verdict = engineVerdict(input, { proofMode, evidenceClass, timing, ...own });
    const moments = momentData.flatMap(({ traceIndex, segments }) =>
      segments.map((segment) => ({
        recipeRunId: input.recipeRunId,
        videoDigest: segment.videoDigest,
        traceIndex,
      })),
    );
    const qualified = qualifiedJudgments
      .filter((entry) => normalizeRecipeClaimId(entry.claimId) === id)
      .at(-1);
    const judgment =
      qualified ??
      input.judgments?.filter((entry) => normalizeRecipeClaimId(entry.claimId) === id).at(-1);
    if (verdict === 'awaiting-review' && judgment && proofMode !== 'review') {
      if (
        judgment.recipeRunId !== input.recipeRunId ||
        !judgment.actor.trim() ||
        // Without a moment only a gateway receipt can name the files that were judged.
        (!qualified && !moments.length) ||
        !validVisualJudgmentReason(qualified?.kind, judgment.verdict, judgment.reason) ||
        !Number.isFinite(Date.parse(judgment.judgedAt)) ||
        digestRecipeDocument(judgment.moments) !== digestRecipeDocument(moments)
      )
        throw new Error(`Visual judgment for ${id} does not bind these retained moments.`);
      verdict = judgment.verdict === 'confirmed' ? 'proven' : 'failed';
    }
    return {
      id,
      text: declaration.claim,
      kind: declaration.kind ?? 'acceptance',
      ...(declaration.parentId ? { parentId: normalizeRecipeClaimId(declaration.parentId) } : {}),
      proofMode,
      verdict,
      ...(evidenceClass ? { evidenceClass } : {}),
      recipeNodes,
      assertionIndices,
      evidence: [...new Set(evidence)],
      timing,
      moments,
      ...(verdict === 'missing'
        ? { note: missingNote(recipeNodes, indices.length > 0 && !indices.includes(null)) }
        : {}),
    };
  });
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const resolved = new Set<string>();
  /** What a review claim's children observed: the claim states no class, but its parent counts it. */
  const reviewed = new Map<string, RecipeClaimEvidence['evidenceClass']>();
  function aggregate(id: string): RecipeClaimEvidence {
    const claim = byId.get(id)!;
    if (resolved.has(id)) return claim;
    const children = claims
      .filter((child) => child.parentId === id)
      .map((child) => aggregate(child.id));
    if (children.length) {
      const verdicts = children.map((child) => child.verdict);
      if (claim.recipeNodes.length || claim.proofMode === 'review') verdicts.push(claim.verdict);
      claim.verdict = parentVerdictOrder.find((verdict) => verdicts.includes(verdict)) ?? 'proven';
      const weakest = weakestEvidenceClass(
        [...(claim.recipeNodes.length ? [claim] : []), ...children].map(
          (row) => row.evidenceClass ?? reviewed.get(row.id),
        ),
      );
      // The contract gives a review claim no class, whatever its children observed.
      if (claim.proofMode === 'review') reviewed.set(id, weakest);
      else claim.evidenceClass = weakest;
      claim.recipeNodes = [
        ...new Set([...claim.recipeNodes, ...children.flatMap((child) => child.recipeNodes)]),
      ];
      claim.assertionIndices = [
        ...new Set([
          ...claim.assertionIndices,
          ...children.flatMap((child) => child.assertionIndices),
        ]),
      ];
      claim.evidence = [
        ...new Set([...claim.evidence, ...children.flatMap((child) => child.evidence)]),
      ];
      claim.moments = [...claim.moments, ...children.flatMap((child) => child.moments)];
      claim.timing = children.some((child) => child.timing === 'outside-recording')
        ? 'outside-recording'
        : children.some((child) => child.timing === 'untimed')
          ? 'untimed'
          : 'measured';
      if (claim.verdict !== 'missing') delete claim.note;
    }
    resolved.add(id);
    return claim;
  }
  return claims.map((claim) => aggregate(claim.id));
}

const enforcesEvidenceClassRule = ({
  proofRule = PROOF_INFERENCE_VERSION,
}: DeriveRecipeClaimsInput) => requiresEvidenceClassRule(proofRule);

/** The claim's own verdict before a person's judgment and its children. */
function engineVerdict(
  input: DeriveRecipeClaimsInput,
  claim: Pick<
    RecipeClaimEvidence,
    'proofMode' | 'recipeNodes' | 'evidenceClass' | 'timing' | 'evidence'
  > & { indices: readonly (number | null)[] },
): RecipeClaimVerdict {
  const { proofMode, indices } = claim;
  // ADR-062 Amendment 18: no node proves a review claim; only a certified code review does.
  if (proofMode === 'review') return input.codeReviewCertified ? 'proven' : 'awaiting-review';
  if (indices.some((index) => index !== null && input.trace[index]?.ok === false)) return 'failed';
  if (!claim.recipeNodes.length || indices.includes(null)) return 'missing';
  if (enforcesEvidenceClassRule(input) && claim.evidenceClass === 'unverified') return 'missing';
  if (proofMode === 'state') return 'proven';
  return claim.timing !== 'outside-recording' || screenshotReplacesVideo(input, claim.evidence)
    ? 'awaiting-review'
    : 'weak';
}

/** A provider declared, before the run, that its target has no video recorder. */
function targetCannotRecord(input: DeriveRecipeClaimsInput): boolean {
  return (
    input.recordingStatus === 'not-required' &&
    Boolean(input.recordingReason?.trim()) &&
    Boolean(input.recordingUnsupportedReason?.trim())
  );
}

/** Only a file a review receipt can name makes the claim reviewable. */
function screenshotReplacesVideo(
  input: DeriveRecipeClaimsInput,
  evidence: readonly string[],
): boolean {
  return (
    targetCannotRecord(input) &&
    input.artifacts.some(
      ({ type, path }) =>
        type === 'screenshot' && isReviewableMediaFile(path) && evidence.includes(path),
    )
  );
}

/**
 * The capture node names this claim in `ac`, and the artifact's binding agrees with that node. A
 * `before` shot shows the old state, so it is not proof. Templated bindings cannot be checked
 * against the retained recipe and do not count.
 */
function isClaimScreenshot(
  { type, capture }: RecipeArtifactManifestEntry,
  claimId: string,
  nodes: ReadonlyMap<string, ProofNode>,
): boolean {
  const node = capture && nodes.get(capture.nodeId);
  return (
    type === 'screenshot' &&
    capture?.ac === claimId &&
    isRecipeVisualCaptureAction(node?.action) &&
    typeof node?.ac === 'string' &&
    captureClaimId(node.ac, node.captureClaimBindings) === claimId &&
    capture.role === node.role &&
    capture.role !== 'before'
  );
}

/**
 * The trace index of every assertion the claim requires; null for one that never executed. Only a
 * declared retry group may replace an earlier result. Repeated ordinary occurrences remain
 * required, so their failure cannot disappear.
 */
function requiredProofIndices(
  input: DeriveRecipeClaimsInput,
  recipeNodes: readonly string[],
): (number | null)[] {
  const { nodes, trace, artifacts } = input;
  /** The assertions of each occurrence; none when it executed no eligible one. */
  const required = new Map<string, number[][]>();
  for (const nodeId of recipeNodes) {
    const node = nodes.get(nodeId)!;
    const group =
      typeof node.retryGroup === 'string'
        ? qualifyProofNodeRef(nodeId, `retry:${node.retryGroup}`)
        : nodeId;
    const occurrences = trace.flatMap((entry, index) =>
      (entry.nodeId ?? entry.id) === nodeId
        ? [executedProofIndices(nodeId, nodes, trace, artifacts, index + 1)]
        : [],
    );
    required.set(group, [
      ...(required.get(group) ?? []),
      ...(occurrences.length ? occurrences : [[]]),
    ]);
  }
  return [...required].flatMap(([group, occurrences]): (number | null)[] => {
    if (!group.includes('retry:'))
      return occurrences.flatMap((indices) => (indices.length ? indices : [null]));
    if (!occurrences.at(-1)!.length) return [null];
    const last = occurrences.reduce((best, next) =>
      Math.max(-1, ...next) > Math.max(-1, ...best) ? next : best,
    );
    // Before rule 4 a retried call kept only its last assertion.
    return enforcesEvidenceClassRule(input) ? last : [Math.max(...last)];
  });
}

function missingProofNote(
  reason: string,
  recipeNodes: readonly string[],
  nodes: ReadonlyMap<string, ProofNode>,
  unbound: ReadonlyMap<string, string>,
): string {
  const relevant = [...unbound].filter(([nodeId]) =>
    recipeNodes.some(
      (required) =>
        nodeId === required ||
        (nodes.get(required)?.action === 'call' && nodeId.startsWith(`${required}/`)),
    ),
  );
  return [reason, ...relevant.map(([, note]) => note)].join(' ');
}

/** ADR-083: an attachment adds its indexed files to the evidence and is never required. */
function claimNodes(
  nodes: ReadonlyMap<string, ProofNode>,
  excluded: ReadonlySet<string>,
  id: string,
): { recipeNodes: string[]; attachments: string[] } {
  const naming = [...nodes].filter(
    ([nodeId, node]) =>
      !excluded.has(nodeId) && node.proves?.some((claim) => normalizeRecipeClaimId(claim) === id),
  );
  const ids = (attachment: boolean) =>
    naming
      .filter(([, node]) => isEvidenceAttachment(node) === attachment)
      .map(([nodeId]) => nodeId);
  return { recipeNodes: ids(false), attachments: ids(true) };
}

/** The claim's recordings, the files its nodes assert on, and what its nodes indexed. */
function claimEvidenceFiles(
  input: DeriveRecipeClaimsInput,
  media: ReadonlySet<string>,
  nodes: ReadonlySet<string | undefined>,
  recipeNodes: readonly string[],
  claimId: string,
): string[] {
  const unrecordable = targetCannotRecord(input);
  const assertionFiles = new Set(
    recipeNodes.flatMap((nodeId) => {
      const file = input.nodes.get(nodeId)?.path;
      return typeof file === 'string' ? [file] : [];
    }),
  );
  return input.artifacts
    .filter(
      (artifact) =>
        media.has(artifact.path) ||
        assertionFiles.has(artifact.path) ||
        (artifact.nodeId !== undefined && nodes.has(artifact.nodeId)) ||
        (unrecordable && isClaimScreenshot(artifact, claimId, input.nodes)),
    )
    .map((artifact) => artifact.path);
}

/** Reuse the engine's graph traversal: an unselected branch is not a skipped required check. */
function unselectedProofNodes(
  nodes: ReadonlyMap<string, ProofNode>,
  trace: readonly ProofTraceEntry[],
): Set<string> {
  const qualified = Object.fromEntries(
    [...nodes].map(([id, node]) => [
      id,
      {
        ...node,
        ...(node.next ? { next: qualifyProofNodeRef(id, node.next) } : {}),
        ...(node.default ? { default: qualifyProofNodeRef(id, node.default) } : {}),
        ...(node.cases
          ? {
              cases: Object.fromEntries(
                Object.entries(node.cases).map(([key, target]) => [
                  key,
                  qualifyProofNodeRef(id, target),
                ]),
              ),
            }
          : {}),
      },
    ]),
  );
  const excluded = new Set<string>();
  for (const entry of trace) {
    const id = entry.nodeId ?? entry.id;
    if (!id || !entry.next) continue;
    const node = qualified[id];
    if (!node?.cases) continue;
    const selected = qualifyProofNodeRef(id, entry.next);
    const selectedNodes = reachableNodes(qualified, selected);
    const otherTargets = [...Object.values(node.cases), ...(node.default ? [node.default] : [])];
    for (const target of otherTargets) {
      if (target === selected) continue;
      for (const other of reachableNodes(qualified, target)) {
        if (!selectedNodes.has(other)) excluded.add(other);
      }
    }
  }
  for (const id of nodes.keys())
    if ([...excluded].some((parent) => id.startsWith(`${parent}/`))) excluded.add(id);
  return excluded;
}
