import {
  type EvidenceReviewModel,
  type ScreenshotCaption,
  screenshotCaption,
  screenshotCaptionReader,
} from '@farmslot/adapter-sdk/evidence';
import type { RunRecordedEvidenceReview } from '@farmslot/protocol';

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

/** Captions from one attempt's own manifest, by the paths its file list uses. */
export function attemptScreenshotCaptions(manifestText: string): CaptionSource | null {
  if (!manifestText) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    // A damaged manifest costs the titles only: generated filenames still give theirs.
    return null;
  }
  return { screenshotCaption: screenshotCaptionReader({ manifest }, 'artifacts/') };
}
