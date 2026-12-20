import { canonicalRecipeJson, digestRecipeDocument } from '../recipe/digest.js';

import type { EvidenceAccessTier, EvidencePublishMode } from './evidence-publish.js';

// ADR-082: the immutable, content-addressed evidence a reviewer reads without a gateway.

export const EVIDENCE_REVIEW_BUNDLE_SCHEMA = 'farmslot-evidence-review-bundle-v1';

/** Locked by ADR-082. Over budget, the builder drops clips before stills, never a verdict. */
export const EVIDENCE_REVIEW_BUDGETS = {
  clipMs: 20_000,
  clipBytes: 4 * 1024 * 1024,
  gifMs: 8_000,
  gifBytes: 2 * 1024 * 1024,
  bundleBytes: 40 * 1024 * 1024,
} as const;

export const EVIDENCE_VERDICTS = [
  'proven',
  'failed',
  'missing',
  'scope-review',
  'untestable',
] as const;
export type EvidenceVerdict = (typeof EVIDENCE_VERDICTS)[number];

export const EVIDENCE_IMAGE_TYPES = ['image/webp', 'image/png', 'image/gif'] as const;
export const EVIDENCE_VIDEO_TYPES = ['video/mp4', 'video/webm'] as const;
export type EvidenceBlobMediaType =
  | (typeof EVIDENCE_IMAGE_TYPES)[number]
  | (typeof EVIDENCE_VIDEO_TYPES)[number];

export interface EvidenceBlobRef {
  /** Hex; also the object key. */
  sha256: string;
  mediaType: EvidenceBlobMediaType;
  bytes: number;
}

export interface EvidenceClip {
  video: EvidenceBlobRef;
  /** The padded measured range in the original recording, in milliseconds. */
  startMs: number;
  endMs: number;
  /** For the GitHub comment only, which plays GIF but not video. */
  gifPreview?: EvidenceBlobRef;
}

export interface EvidenceExpectation {
  text: string;
  ok: boolean;
  traceIndex: number;
}

export interface EvidenceCase {
  /** QA case id, or the criterion id when the run proves it in one case. */
  id: string;
  label: string;
  verdict: EvidenceVerdict;
  expectations: EvidenceExpectation[];
  stills: EvidenceBlobRef[];
  clip?: EvidenceClip;
  note?: string;
}

export interface EvidenceCriterionCounts {
  proven: number;
  failed: number;
  missing: number;
  scopeReview: number;
}

export interface EvidenceCriterion {
  /** The criterion id as registered, never renumbered. */
  id: string;
  text: string;
  registration: 'registered' | 'derived';
  /** Always `reduceEvidenceVerdict` over the cases. */
  verdict: EvidenceVerdict;
  cases: EvidenceCase[];
  counts: EvidenceCriterionCounts;
}

/** One executed intent in trace order: the run view's step with file paths replaced by digests. */
export interface EvidenceStoryStep {
  traceIndex: number;
  nodeId: string;
  action: string;
  intent: string;
  ok: boolean;
  proves: string[];
  stills: EvidenceBlobRef[];
  /** Milliseconds from the run's start; null when the trace has no time. */
  atMs: number | null;
}

export interface EvidenceReviewBundle {
  schema: typeof EVIDENCE_REVIEW_BUNDLE_SCHEMA;
  task: { initialAsk: string; source?: { kind: 'issue' | 'note'; ref: string } };
  repo: { name: string; baseSha: string; headSha: string; prNumber?: number };
  run: { id: string; recipe: string; endedAt: string; producer: string };
  criteria: EvidenceCriterion[];
  story: EvidenceStoryStep[];
  /** `off` keeps verdicts and drops every still and clip: the PR gets the table alone. */
  policy: { mode: EvidencePublishMode; tier: EvidenceAccessTier };
  redaction: { scrubber: string; version: number };
}

/**
 * One failed case fails the criterion; no majority vote. An untestable case keeps it from
 * reading proven, and a criterion with no case is missing its proof.
 */
export function reduceEvidenceVerdict(
  cases: readonly Pick<EvidenceCase, 'verdict'>[],
): EvidenceVerdict {
  const verdicts = new Set(cases.map((entry) => entry.verdict));
  for (const verdict of ['failed', 'missing', 'scope-review', 'untestable'] as const)
    if (verdicts.has(verdict)) return verdict;
  return verdicts.has('proven') ? 'proven' : 'missing';
}

export function countEvidenceCases(
  cases: readonly Pick<EvidenceCase, 'verdict'>[],
): EvidenceCriterionCounts {
  const count = (verdict: EvidenceVerdict) =>
    cases.filter((entry) => entry.verdict === verdict).length;
  return {
    proven: count('proven'),
    failed: count('failed'),
    missing: count('missing'),
    scopeReview: count('scope-review'),
  };
}

/** The stored `bundle.json` bytes: sorted keys, UTF-8, no whitespace. */
export const canonicalEvidenceBundleJson = (bundle: EvidenceReviewBundle): string =>
  canonicalRecipeJson(bundle);

/** `sha256:<hex>` of the canonical JSON, so any changed verdict, still or commit is a new id. */
export const evidenceBundleId = (bundle: EvidenceReviewBundle): string =>
  digestRecipeDocument(bundle);

/** Every blob reference in reading order, repeats included. */
export function evidenceBundleBlobRefs(
  bundle: Pick<EvidenceReviewBundle, 'criteria' | 'story'>,
): EvidenceBlobRef[] {
  return [
    ...bundle.criteria.flatMap((criterion) =>
      criterion.cases.flatMap((entry) => [
        ...entry.stills,
        ...(entry.clip ? [entry.clip.video] : []),
        ...(entry.clip?.gifPreview ? [entry.clip.gifPreview] : []),
      ]),
    ),
    ...bundle.story.flatMap((step) => step.stills),
  ];
}

/** Every blob the bundle names, once per digest, in reading order. */
export const evidenceBundleBlobs = (
  bundle: Pick<EvidenceReviewBundle, 'criteria' | 'story'>,
): EvidenceBlobRef[] => [
  ...new Map(evidenceBundleBlobRefs(bundle).map((ref) => [ref.sha256, ref])).values(),
];

/** What the 40 MB budget counts: the stored JSON and each blob once. */
export const evidenceBundleBytes = (bundle: EvidenceReviewBundle): number =>
  evidenceBundleBlobs(bundle).reduce(
    (sum, ref) => sum + ref.bytes,
    new TextEncoder().encode(canonicalEvidenceBundleJson(bundle)).byteLength,
  );
