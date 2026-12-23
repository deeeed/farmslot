// How one criterion is laid out in Compare by AC. Command Center and Companion both render
// this, so neither client decides on its own what an absent capture looks like.
import { evidenceInlineClipForRow } from './evidence-clip-window.js';
import {
  type EvidenceReviewComparisonFilter,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonRow,
  matchesComparisonFilter,
} from './evidence-review-comparisons.js';
import type {
  EvidenceReviewArtifact,
  EvidenceReviewClaimDisplay,
  EvidenceReviewClip,
  EvidenceReviewModel,
} from './evidence-review-model.js';

export interface EvidenceReviewComparisonViewRow extends EvidenceReviewComparisonRow {
  primaryClip: EvidenceReviewClip | null;
  primaryFiles: readonly EvidenceReviewArtifact[];
}

type CaptureRole = 'before' | 'after';

export interface EvidenceRowLayout {
  /**
   * `pair`: Before and After side by side. `proof`: whatever single-sided proof exists, with no
   * placeholder for the rest. `compact`: nothing visual, so the criterion is one line.
   */
  kind: 'pair' | 'proof' | 'compact';
  /** Roles with a selected capture, or with several to choose from. */
  sides: readonly CaptureRole[];
  /** The recorded sub-clip to play inline. */
  clip?: EvidenceReviewClip;
  /** The image shown when no role has a qualified capture. */
  lead?: EvidenceReviewComparisonMedia;
  /** The criterion's other proof images. */
  more: readonly EvidenceReviewComparisonMedia[];
  /** Captures a comparison refused that the card does not already show. */
  unavailable: readonly EvidenceReviewComparisonMedia[];
}

function hasSide(row: EvidenceReviewComparisonViewRow, role: CaptureRole): boolean {
  const selected = role === 'before' ? row.selectedBefore : row.selectedAfter;
  return Boolean(selected) || row[role].filter((media) => media.eligible).length > 1;
}

export function evidenceRowLayout(row: EvidenceReviewComparisonViewRow): EvidenceRowLayout {
  const sides = (['before', 'after'] as const).filter((role) => hasSide(row, role));
  // An After with no frozen revision to check against cannot be compared, but it still shows the
  // result. One that contradicts the revision stays behind its refusal.
  const unchecked = sides.length
    ? []
    : row.after.filter(
        (media) => !media.eligible && media.limitationCode === 'comparison-source-unavailable',
      );
  const images = [...unchecked, ...row.proof];
  const lead = sides.length ? undefined : images[0];
  const shown = new Set(images);
  const unavailable = [...row.before, ...row.after].filter(
    (media) => !media.eligible && !shown.has(media),
  );
  const clip = evidenceInlineClipForRow(row);
  const visual =
    sides.length ||
    images.length ||
    unavailable.length ||
    row.review.length ||
    row.primaryFiles.length ||
    clip;
  return {
    kind: sides.length === 2 ? 'pair' : visual ? 'proof' : 'compact',
    sides,
    ...(clip ? { clip } : {}),
    ...(lead ? { lead } : {}),
    more: lead ? images.slice(1) : images,
    unavailable,
  };
}

/**
 * Retained media to surface beside the criteria: only while no criterion has a capture of its
 * own, when hiding it behind the Unassigned filter would make the run look unproven.
 */
export function evidenceFallbackMedia(
  model: Pick<EvidenceReviewModel, 'comparisonFilter' | 'comparisonView' | 'unassigned'>,
): readonly EvidenceReviewComparisonMedia[] {
  if (model.comparisonFilter !== 'all') return [];
  if (model.comparisonView.rows.some((row) => evidenceRowLayout(row).kind !== 'compact')) return [];
  const images = model.unassigned.filter((media) => media.mediaType === 'image');
  return [...images, ...model.unassigned.filter((media) => media.mediaType !== 'image')];
}

/** The rows and unassigned media one filter shows. */
export function projectComparisonView(
  comparison: {
    rows: readonly EvidenceReviewComparisonRow[];
    unassigned: readonly EvidenceReviewComparisonMedia[];
  },
  filter: EvidenceReviewComparisonFilter,
  claimDisplay: (claimId: string) => EvidenceReviewClaimDisplay,
  artifactPrefix = '',
): EvidenceReviewModel['comparisonView'] {
  const filtered = (media: readonly EvidenceReviewComparisonMedia[]) =>
    media.filter((entry) => matchesComparisonFilter(entry, filter));
  const moments = filter === 'all' || filter === 'moments';
  const viewRow = (row: EvidenceReviewComparisonRow): EvidenceReviewComparisonViewRow => {
    const display = claimDisplay(row.claim.id);
    const primaryClip = moments ? display.clip : null;
    const shownPaths = new Set([
      row.selectedBefore?.artifactPath,
      row.selectedAfter?.artifactPath,
      ...row.proof.map((media) => media.artifactPath),
    ]);
    if (primaryClip) shownPaths.add(`${artifactPrefix}${primaryClip.videoPath}`);
    const before = filtered(row.before);
    const after = filtered(row.after);
    return {
      ...row,
      primaryClip,
      primaryFiles: display.selected.filter(
        (file) =>
          !shownPaths.has(file.artifactPath) &&
          (filter === 'all' || (filter === 'screenshots' && file.mediaType === 'image')),
      ),
      claim: { ...row.claim, clips: moments ? row.claim.clips : [] },
      before,
      after,
      review: filtered(row.review),
      proof: filtered(row.proof),
      selectedBefore: before.find((media) => media.identity === row.selectedBefore?.identity),
      selectedAfter: after.find((media) => media.identity === row.selectedAfter?.identity),
    };
  };
  return {
    rows: filter === 'unassigned' ? [] : comparison.rows.map(viewRow),
    unassigned: ['all', 'unassigned', 'screenshots', 'moments'].includes(filter)
      ? filtered(comparison.unassigned)
      : [],
  };
}
