import {
  type EvidenceReviewModel,
  type ScreenshotCaption,
  screenshotCaption,
} from '@farmslot/adapter-sdk/evidence';
import type { RecipeRunArtifactGroup, RunRecordedEvidenceReview } from '@farmslot/protocol';

import type { CaptionSource } from '../shared/screenshot-caption.js';

type Recorded = Pick<RunRecordedEvidenceReview, 'artifactPrefix' | 'packagePath'>;

const readers = new WeakMap<CaptionSource, CaptionSource>();

/**
 * Captions by the run's own file paths. The open package belongs to one attempt, and its model may
 * name files from that attempt's root, so a same-named file elsewhere in the run is not its file.
 */
export function runScreenshotCaptions(
  model: Pick<EvidenceReviewModel, 'screenshotCaption'> | null,
  recorded: Recorded | null | undefined,
): CaptionSource | null {
  if (!model) return null;
  const known = readers.get(model);
  if (known) return known;
  const { artifactPrefix = 'artifacts/', packagePath = '.' } = recorded ?? {};
  const root = packagePath === '.' ? 'artifacts/' : `artifacts/${packagePath}/`;
  const reader: CaptionSource = {
    screenshotCaption: (path: string): ScreenshotCaption | null =>
      path.startsWith(root)
        ? model.screenshotCaption(`${artifactPrefix}${path.slice(root.length)}`)
        : screenshotCaption(path),
  };
  readers.set(model, reader);
  return reader;
}

/** The same captions for an attempt's files, which its own list names from the attempt's root. */
export function attemptScreenshotCaptions(
  captions: CaptionSource | null,
  attempt: Pick<RecipeRunArtifactGroup, 'artifactRoot'> | null,
): CaptionSource | null {
  // The root is absolute, or relative to the task.
  const root = `/${attempt?.artifactRoot?.replaceAll('\\', '/').replace(/\/+$/, '') ?? ''}/`;
  const at = root.lastIndexOf('/artifacts/');
  if (!captions || at < 0) return null;
  const prefix = root.slice(at + 1);
  return {
    screenshotCaption: (path) =>
      captions.screenshotCaption(`${prefix}${path.replace(/^artifacts\//, '')}`),
  };
}
