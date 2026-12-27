import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type {
  FamilyObservabilityArtifact,
  RecipeRunArtifactGroup,
  RunDecision,
} from '@farmslot/protocol';
import { type RunVisualEvidence, selectRunVisualEvidence } from '@farmslot/review-dispatch';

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
  const evidence = selectRunVisualEvidence({
    runArtifacts: artifacts(),
    recipeRuns: host._recipeRuns,
    selectedRecipeRunId: host._evidenceGroupId,
    model,
    snapshotOnly,
  });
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
