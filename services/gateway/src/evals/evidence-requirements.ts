// Which evidence a result package's rubric asks for, and whether the trial left it.
import {
  EVAL_REVIEW_COMMENTS,
  EVAL_REVIEW_REPORT,
  type EvalBlindTrial,
  type EvalEvidenceRequirement,
  type FamilyDiffProvenance,
  type FamilyObservabilityArtifact,
} from '@farmslot/protocol';

import type { VisualEvidence } from './visual-evidence.js';

export function finalizeEvidenceRequirements(
  requirements: EvalEvidenceRequirement[] | undefined,
  blind: EvalBlindTrial | undefined,
  input: VisualEvidence & {
    diff: FamilyDiffProvenance;
    validationEvidence: FamilyObservabilityArtifact[];
  },
): EvalEvidenceRequirement[] | undefined {
  if (!requirements) return undefined;
  // The files that make up the worker's report.
  const reportPaths = blind?.reviewInput
    ? [EVAL_REVIEW_REPORT, EVAL_REVIEW_COMMENTS]
    : ['artifacts/report.md'];
  const artifactPaths = new Set(input.validationEvidence.map((artifact) => artifact.path));
  return requirements.map((requirement) => {
    if (requirement.id === 'diff' && input.diff.available) {
      return {
        ...requirement,
        state: 'present',
        artifactPaths: input.diff.artifactPath
          ? [input.diff.artifactPath]
          : requirement.artifactPaths,
      };
    }
    if (requirement.id === 'report' && reportPaths.every((file) => artifactPaths.has(file))) {
      return { ...requirement, state: 'present', artifactPaths: reportPaths };
    }
    if (requirement.id === 'visuals' && input.visualEvidence.length > 0) {
      return {
        ...requirement,
        state: 'present',
        artifactPaths: input.visualEvidence.map((entry) => entry.artifact.path),
      };
    }
    if (requirement.id === 'visuals' && input.rejectedVisualEvidence) {
      const reasons = input.rejectedVisualEvidence.flatMap((m) => m.visualIntegrity?.reasons ?? []);
      return {
        ...requirement,
        state: 'failed',
        note: `Every visual was rejected: ${[...new Set(reasons)].join(', ')}`,
      };
    }
    return requirement;
  });
}
