import {
  type AcceptanceEvidenceLink,
  type ArtifactRef,
  EVIDENCE_PADDING_MS,
  type RecipeEvidenceCaptureBinding,
  type RecordedEvidencePackageInput,
  type ReviewDiffSnapshot,
} from '@farmslot/protocol';
import {
  groupRecipeCaptureComparisons,
  indexRecordingTimelines,
  occurrenceRecordingCoverage,
} from '@farmslot/recipe-runner/evidence';

import type {
  EvidenceReviewArtifact,
  EvidenceReviewClaim,
  EvidenceReviewClip,
} from './evidence-review-model.js';

export type EvidenceReviewComparisonFilter =
  | 'all'
  | 'before'
  | 'after'
  | 'review'
  | 'screenshots'
  | 'moments'
  | 'unassigned';
export interface EvidenceReviewComparisonMedia extends EvidenceReviewArtifact {
  identity: string;
  originalPath: string;
  recipeRunId?: string;
  capture?: RecipeEvidenceCaptureBinding;
  clips: readonly EvidenceReviewClip[];
  limitation?: string;
  limitationCode?: 'comparison-source-unavailable' | 'comparison-source-mismatch';
  timing: 'measured' | 'untimed' | 'outside-recording';
  eligible: boolean;
}
export interface EvidenceReviewComparisonRow {
  claim: EvidenceReviewClaim;
  sourceUrl?: string;
  before: readonly EvidenceReviewComparisonMedia[];
  after: readonly EvidenceReviewComparisonMedia[];
  review: readonly EvidenceReviewComparisonMedia[];
  /**
   * Captures of this criterion with no recorded Before/After role: the stills its claim names
   * and the images the run's evidence manifest links to it. Shown as proof, never compared.
   */
  proof: readonly EvidenceReviewComparisonMedia[];
  selectedBefore?: EvidenceReviewComparisonMedia;
  selectedAfter?: EvidenceReviewComparisonMedia;
}
export interface EvidenceReviewComparisonTransform {
  scale: number;
  x: number;
  y: number;
}

type GroupedCapture = ReturnType<typeof groupRecipeCaptureComparisons>['media'][number];

/** One package capture with the moments its own recording measured. */
function comparisonMedia(
  original: GroupedCapture,
  prefix: string,
  invalid: boolean,
): EvidenceReviewComparisonMedia {
  const capture = original.capture;
  const source = original.source;
  const timelines = indexRecordingTimelines(Object.values(source.timelines));
  const coverage =
    capture && !invalid
      ? occurrenceRecordingCoverage(
          capture.traceIndex,
          source.claims?.recording.segments ?? [],
          timelines,
        )
      : { timing: 'untimed' as const, segments: [] };
  const candidate: EvidenceReviewComparisonMedia = {
    path: original.path,
    artifactPath: `${prefix}${original.path}`,
    originalPath: original.originalPath,
    identity: `${source.claims?.recipeRunId ?? 'unbound'}:${original.path}`,
    recipeRunId: source.claims?.recipeRunId,
    capture,
    name: original.label,
    mediaType: original.type === 'screenshot' ? 'image' : 'video',
    timing: coverage.timing,
    eligible: original.eligible && !invalid,
    limitation: original.reason,
    limitationCode: original.reasonCode,
    clips:
      coverage.timing === 'measured'
        ? coverage.segments.map((segment) => {
            const timeline = timelines.get(segment.videoPath)!;
            const marker = timeline.markers.find(
              (entry) => entry.traceIndex === capture!.traceIndex,
            )!;
            return {
              videoPath: `${original.root}${segment.videoPath}`,
              videoDigest: segment.videoDigest,
              traceIndex: capture!.traceIndex,
              momentMs: (marker.startRangeMs[0] + marker.startRangeMs[1]) / 2,
              startMs: Math.max(0, marker.startRangeMs[0] - EVIDENCE_PADDING_MS),
              endMs: Math.min(timeline.durationMs, marker.endRangeMs[1] + EVIDENCE_PADDING_MS),
              caption: original.label,
              moment: {
                recipeRunId: capture!.recipeRunId,
                videoDigest: segment.videoDigest,
                traceIndex: capture!.traceIndex,
              },
            };
          })
        : [],
  };
  candidate.limitation ??=
    coverage.timing === 'measured'
      ? undefined
      : coverage.timing === 'outside-recording'
        ? 'Outside recording'
        : 'Untimed; no video timestamp';
  return candidate;
}

/** Task media outside the package: viewable, never bound. */
function unboundMedia(artifact: ArtifactRef): EvidenceReviewComparisonMedia | undefined {
  const type =
    artifact.type === 'screenshot' || /\.(?:png|jpe?g|webp|gif|svg)$/iu.test(artifact.path)
      ? 'image'
      : artifact.type === 'video' || /\.(?:mp4|mov|webm|m4v)$/iu.test(artifact.path)
        ? 'video'
        : undefined;
  if (!type) return undefined;
  return {
    path: artifact.path,
    artifactPath: artifact.path,
    originalPath: artifact.path,
    name: artifact.label ?? artifact.path,
    identity: `unbound:${artifact.path}`,
    mediaType: type,
    clips: [],
    timing: 'untimed',
    eligible: false,
    limitation: 'No recorded AC and role binding',
  };
}

/** One grouping and source check for both clients. Missing bindings never become pairs. */
export function projectEvidenceComparisons(
  pkg: RecordedEvidencePackageInput | undefined,
  claims: readonly EvidenceReviewClaim[],
  prefix: string,
  inventory: readonly ArtifactRef[],
  snapshot?: Pick<ReviewDiffSnapshot, 'baseSha' | 'headSha'>,
  sourceUrl?: string,
  invalid = false,
  captureLinks: readonly AcceptanceEvidenceLink[] = [],
): {
  rows: EvidenceReviewComparisonRow[];
  unassigned: EvidenceReviewComparisonMedia[];
  media: EvidenceReviewComparisonMedia[];
} {
  const rows = claims.map(
    (claim): EvidenceReviewComparisonRow => ({
      claim,
      sourceUrl,
      before: [],
      after: [],
      review: [],
      proof: [],
    }),
  );
  const byClaim = new Map(rows.map((row) => [row.claim.id, row]));
  // The whole recording is already a criterion's clip.
  const recordings = new Set(
    (pkg?.claims?.recording?.segments ?? []).map((segment) => segment.videoPath),
  );
  const links = new Map(captureLinks.map((link) => [link.id, link.evidence]));
  const linkedRows = rowsByPath(rows, (row) =>
    (links.get(row.claim.id) ?? [])
      .filter((file) => !recordings.has(file))
      .map((file) => `${prefix}${file}`),
  );
  const stillRows = rowsByPath(rows, (row) =>
    row.claim.evidence
      .filter((file) => file.mediaType === 'image')
      .map((file) => file.artifactPath),
  );
  const media: EvidenceReviewComparisonMedia[] = [];
  const unassigned: EvidenceReviewComparisonMedia[] = [];
  const grouped = pkg ? groupRecipeCaptureComparisons(pkg, claims, snapshot) : { media: [] };
  for (const original of grouped.media) {
    const candidate = comparisonMedia(original, prefix, invalid);
    const { capture } = candidate;
    const row = capture?.ac ? byClaim.get(capture.ac) : undefined;
    const owners = new Set(
      !invalid && canBeLinkedProof(candidate, snapshot?.headSha)
        ? [
            ...(stillRows.get(candidate.artifactPath) ?? []),
            ...(linkedRows.get(candidate.artifactPath) ?? []),
          ]
        : [],
    );
    if (capture?.role && row && !invalid) {
      row[capture.role] = [...row[capture.role], candidate];
      owners.delete(row);
      addProof(owners, candidate);
    } else {
      // A role-less capture of this package names its own criterion; a baseline's never does.
      if (row && !original.root && !invalid) owners.add(row);
      if (owners.size) {
        // Nothing is compared, so a missing role or revision is no limitation of the image.
        if (!capture) candidate.limitation = undefined;
        addProof(owners, candidate);
      } else {
        candidate.limitation ??= 'No recorded AC and role binding';
        unassigned.push(candidate);
      }
    }
    media.push(candidate);
  }
  const paths = new Set(media.map((entry) => entry.artifactPath));
  for (const artifact of inventory) {
    if (paths.has(artifact.path)) continue;
    const candidate = unboundMedia(artifact);
    if (!candidate) continue;
    const owners = invalid ? undefined : linkedRows.get(artifact.path);
    if (owners) {
      candidate.limitation = undefined;
      addProof(owners, candidate);
    } else unassigned.push(candidate);
    media.push(candidate);
  }
  const sort = (items: readonly EvidenceReviewComparisonMedia[]) =>
    [...items].sort(
      (a, b) =>
        (a.capture?.traceIndex ?? Infinity) - (b.capture?.traceIndex ?? Infinity) ||
        a.artifactPath.localeCompare(b.artifactPath),
    );
  for (const row of rows) {
    row.before = sort(row.before);
    row.after = sort(row.after);
    row.review = sort(row.review);
    row.proof = authoredFirst(row, linkedRows);
    const before = row.before.filter((entry) => entry.eligible);
    const after = row.after.filter((entry) => entry.eligible);
    if (before.length === 1) row.selectedBefore = before[0];
    if (after.length === 1) row.selectedAfter = after[0];
  }
  // Another attempt's media stays reachable, after everything this attempt captured.
  const other = (entry: EvidenceReviewComparisonMedia) =>
    entry.artifactPath.startsWith(prefix) ? 0 : 1;
  return { rows, unassigned: sort(unassigned).sort((a, b) => other(a) - other(b)), media };
}

function addProof(
  owners: ReadonlySet<EvidenceReviewComparisonRow>,
  media: EvidenceReviewComparisonMedia,
): void {
  for (const owner of owners) owner.proof = [...owner.proof, media];
}

/**
 * Whether a link may show this capture as a criterion's result: never a Before, nor an After from
 * another revision. The runner checks sources only for captures that record a criterion.
 */
function canBeLinkedProof(media: EvidenceReviewComparisonMedia, headSha?: string | null): boolean {
  const { capture } = media;
  if (capture?.role === 'before') return false;
  if (capture?.role !== 'after' || media.eligible) return true;
  const { sourceCommit } = capture;
  return (
    media.limitationCode !== 'comparison-source-mismatch' &&
    !capture.sourceDirty &&
    !(sourceCommit && headSha && sourceCommit !== headSha)
  );
}

type RowsByPath = ReadonlyMap<string, ReadonlySet<EvidenceReviewComparisonRow>>;

function rowsByPath(
  rows: readonly EvidenceReviewComparisonRow[],
  pathsOf: (row: EvidenceReviewComparisonRow) => readonly string[],
): RowsByPath {
  const owners = new Map<string, Set<EvidenceReviewComparisonRow>>();
  for (const row of rows)
    for (const path of pathsOf(row)) {
      const owner = owners.get(path);
      if (owner) owner.add(row);
      else owners.set(path, new Set([row]));
    }
  return owners;
}

/** An image someone chose for the criterion explains it better than an automatic still. */
function authoredFirst(
  row: EvidenceReviewComparisonRow,
  linkedRows: RowsByPath,
): EvidenceReviewComparisonMedia[] {
  const authored = (media: EvidenceReviewComparisonMedia) =>
    media.capture || linkedRows.get(media.artifactPath)?.has(row) ? 0 : 1;
  return [...row.proof].sort((a, b) => authored(a) - authored(b));
}

export function matchesComparisonFilter(
  media: EvidenceReviewComparisonMedia,
  filter: EvidenceReviewComparisonFilter,
): boolean {
  if (filter === 'screenshots') return media.mediaType === 'image';
  if (filter === 'moments') return media.clips.length > 0;
  if (filter === 'before' || filter === 'after' || filter === 'review')
    return media.capture?.role === filter;
  return true;
}

export function normalizedComparisonTransform(
  value: EvidenceReviewComparisonTransform,
): EvidenceReviewComparisonTransform {
  const clamp = (number: number, min: number, max: number) => Math.max(min, Math.min(max, number));
  return {
    scale: Number.isFinite(value.scale) ? clamp(value.scale, 1, 4) : 1,
    x: Number.isFinite(value.x) ? clamp(value.x, 0, 1) : 0.5,
    y: Number.isFinite(value.y) ? clamp(value.y, 0, 1) : 0.5,
  };
}
