// One finished run folder as an ADR-082 evidence bundle and the blobs it names.
import {
  buildEvidenceReviewBundle,
  type EvidencePreparedMedia,
  type EvidenceReviewCasePlan,
  type EvidenceReviewGatePackage,
  evidenceReviewStillPaths,
  type EvidenceScrubber,
  planEvidenceReviewCases,
} from '@farmslot/adapter-sdk/evidence';
import {
  type EvidenceBlobRef,
  evidenceBundleBlobs,
  evidenceBundleId,
  type EvidenceClip,
  type EvidenceReviewBundle,
} from '@farmslot/protocol';

import { type EvidenceBlobs, prepareClip, prepareStill } from './evidence-media.js';
import { readRunEvidenceView } from './evidence-view.js';

export interface RunEvidenceBundleOptions {
  task: EvidenceReviewGatePackage['task'];
  repo: EvidenceReviewGatePackage['repo'];
  policy: EvidenceReviewGatePackage['policy'];
  producer: string;
  scrubber: EvidenceScrubber;
  /** Encode one GIF for the PR comment; `clips` mode only. */
  gifPreview?: boolean;
}

export interface RunEvidenceBundle {
  id: string;
  bundle: EvidenceReviewBundle;
  blobs: EvidenceBlobs;
  /** The run's own result; the bundle holds verdicts only. */
  runPassed: boolean;
}

/** The case the PR comment's one GIF shows: the first failed one, else the first with a cue. */
function previewCase(cases: readonly EvidenceReviewCasePlan[]): string | undefined {
  const playable = cases.filter((entry) => entry.cue);
  return (playable.find((entry) => entry.verdict === 'failed') ?? playable[0])?.key;
}

/** Read, encode and freeze. Nothing is written and nothing leaves the machine. */
export async function bundleRunEvidence(
  runDir: string,
  options: RunEvidenceBundleOptions,
): Promise<RunEvidenceBundle> {
  const view = await readRunEvidenceView(runDir);
  const prepared: EvidenceBlobs = new Map();
  const stills = new Map<string, EvidencePreparedMedia<EvidenceBlobRef>>();
  for (const file of evidenceReviewStillPaths(view))
    stills.set(file, await prepareStill(runDir, file, prepared));
  const clips = new Map<string, EvidencePreparedMedia<EvidenceClip>>();
  if (options.policy.mode === 'clips') {
    const cases = [...planEvidenceReviewCases(view).values()].flat();
    const preview = options.gifPreview ? previewCase(cases) : undefined;
    for (const entry of cases)
      if (entry.cue)
        clips.set(
          entry.key,
          await prepareClip(runDir, entry.cue, prepared, { gifPreview: entry.key === preview }),
        );
  }
  const bundle = buildEvidenceReviewBundle(
    view,
    {
      task: options.task,
      repo: options.repo,
      run: { recipe: view.run?.title ?? view.run?.id ?? 'Recipe run', producer: options.producer },
      policy: options.policy,
    },
    { scrubber: options.scrubber, stills, clips },
  );
  // The budget may have dropped media after it was encoded.
  const blobs: EvidenceBlobs = new Map(
    evidenceBundleBlobs(bundle).map((ref) => [ref.sha256, prepared.get(ref.sha256)!]),
  );
  return { id: evidenceBundleId(bundle), bundle, blobs, runPassed: view.run?.status === 'pass' };
}
