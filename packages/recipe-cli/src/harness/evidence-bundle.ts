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
  /**
   * Whether a run file may be published, by its path in the run folder. A still or recording it
   * refuses is left out with a note, as an approval that did not select it requires.
   */
  admit?: (runPath: string) => boolean;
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
  const { mode } = options.policy;
  const refusal = (runPath: string) =>
    mode === 'off'
      ? { dropped: 'evidence media is off' }
      : options.admit && !options.admit(runPath)
        ? { dropped: 'it was not selected for publication' }
        : undefined;
  const stills = new Map<string, EvidencePreparedMedia<EvidenceBlobRef>>();
  for (const file of evidenceReviewStillPaths(view))
    stills.set(file, refusal(file) ?? (await prepareStill(runDir, file, prepared)));
  const clips = new Map<string, EvidencePreparedMedia<EvidenceClip>>();
  if (mode === 'clips') {
    const cases = [...planEvidenceReviewCases(view).values()].flat();
    const preview = options.gifPreview
      ? previewCase(cases.filter((entry) => entry.cue && !refusal(entry.cue.videoPath)))
      : undefined;
    for (const entry of cases)
      if (entry.cue)
        clips.set(
          entry.key,
          refusal(entry.cue.videoPath) ??
            (await prepareClip(runDir, entry.cue, prepared, {
              gifPreview: entry.key === preview,
            })),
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
