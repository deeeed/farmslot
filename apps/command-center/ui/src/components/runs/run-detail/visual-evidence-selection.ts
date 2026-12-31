import { type EvidenceReviewModel, withoutAgentPreviews } from '@farmslot/adapter-sdk/evidence';
import type {
  FamilyObservabilityArtifact,
  RecipeRunArtifactGroup,
  RunDecision,
} from '@farmslot/protocol';
import {
  type RunVisual,
  type RunVisualEvidence,
  selectRunVisualEvidence,
} from '@farmslot/review-dispatch';

import { recipeRunArtifactUrl, runArtifactUrl } from '../../workspace/workspace-artifacts.js';

type Evidence = RunVisualEvidence<FamilyObservabilityArtifact>;

/** The parts of run detail that decide which captures it shows. */
export interface VisualEvidenceHost {
  _recipeRuns: readonly RecipeRunArtifactGroup[];
  _evidenceGroupId: string | null;
  evidenceModel:
    | (Pick<EvidenceReviewModel, 'pairedArtifacts'> & {
        readonly comparisons: readonly {
          selectedBefore?: { identity: string };
          selectedAfter?: { identity: string };
        }[];
      })
    | null;
}

/** Run detail renders on every progress event; the captures change only with these. */
const selected = new WeakMap<
  VisualEvidenceHost,
  { inputs: readonly unknown[]; evidence: Evidence }
>();

export function visualEvidenceFor(
  host: VisualEvidenceHost,
  inputs: readonly unknown[],
  artifacts: () => readonly FamilyObservabilityArtifact[],
  snapshotOnly = false,
): Evidence {
  const model = host.evidenceModel;
  const key = [...inputs, host._recipeRuns, host._evidenceGroupId, model, chosenPairs(model)];
  const held = selected.get(host);
  if (held && key.every((value, index) => value === held.inputs[index])) return held.evidence;
  const all = selectRunVisualEvidence({
    runArtifacts: artifacts(),
    recipeRuns: host._recipeRuns,
    selectedRecipeRunId: host._evidenceGroupId,
    model,
    snapshotOnly,
  });
  // Only after availability is settled: a preview stands in for a screenshot the run lost.
  const visuals = withoutAgentPreviews(all.visuals, (visual) => visual.key);
  const evidence = { ...all, visuals, screenshotCount: visuals.length - all.videoCount };
  selected.set(host, { inputs: key, evidence });
  return evidence;
}

/** The comparison's chooser changes its rows in place, so the model alone does not tell. */
function chosenPairs(model: VisualEvidenceHost['evidenceModel']): string {
  return (model?.comparisons ?? [])
    .map((row) => `${row.selectedBefore?.identity ?? ''}|${row.selectedAfter?.identity ?? ''}`)
    .join('\n');
}

/** A publication gate's captures are its reviewed package's; its bundle holds more. */
export function reviewedCaptures(
  artifacts: FamilyObservabilityArtifact[],
  pin: { status: string; decision?: Pick<RunDecision, 'payload'> },
): FamilyObservabilityArtifact[] {
  const payload = pin.status === 'ready' ? pin.decision?.payload : undefined;
  if (payload?.kind !== 'ready') return artifacts;
  const reviewed = payload.prPackage?.evidenceManifest ?? payload.artifactManifest;
  if (!reviewed) return artifacts;
  const paths = new Set(reviewed.map(({ path }) => path));
  return artifacts.filter(({ path }) => paths.has(path));
}

export type PinnedUrl = (artifact: FamilyObservabilityArtifact) => string;

/**
 * Names the folder or attempt that holds the capture: unqualified, a task folder's path can
 * resolve to the promoted attempt's same-named file. A pinned snapshot has its own address.
 */
export function visualUrl(
  runId: string,
  visual: RunVisual<FamilyObservabilityArtifact>,
  pinnedUrl?: PinnedUrl,
): string {
  const named = { pinCurrentGroup: true };
  if (visual.source === 'recipe')
    return recipeRunArtifactUrl(runId, visual.group, visual.artifact, named);
  const { artifact, rootGroup } = visual;
  if (pinnedUrl) return pinnedUrl(artifact);
  return rootGroup
    ? recipeRunArtifactUrl(runId, rootGroup, artifact, named)
    : runArtifactUrl(runId, artifact);
}
