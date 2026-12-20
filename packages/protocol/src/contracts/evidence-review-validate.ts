import { isRecord } from '../recipe/common.js';

import { privateEvidenceTextIssue } from './evidence-private-text.js';
import { EVIDENCE_ACCESS_TIERS, EVIDENCE_PUBLISH_MODES } from './evidence-publish.js';
import {
  countEvidenceCases,
  EVIDENCE_IMAGE_TYPES,
  EVIDENCE_REVIEW_BUDGETS,
  EVIDENCE_REVIEW_BUNDLE_SCHEMA,
  EVIDENCE_VERDICTS,
  EVIDENCE_VIDEO_TYPES,
  type EvidenceBlobRef,
  evidenceBundleBlobRefs,
  evidenceBundleBytes,
  type EvidenceReviewBundle,
  type EvidenceVerdict,
  reduceEvidenceVerdict,
} from './evidence-review-bundle.js';

type Check = (value: unknown, at: string, issues: string[]) => void;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** Text a reviewer reads. The farm's own paths and addresses never pass. */
const text =
  (max: number, empty = false): Check =>
  (value, at, issues) => {
    if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) {
      issues.push(`${at} must be ${empty ? '' : 'non-empty '}text of at most ${max} characters`);
      return;
    }
    const issue = privateEvidenceTextIssue(value);
    if (issue) issues.push(`${at} contains ${issue}`);
  };
const match =
  (pattern: RegExp, what: string): Check =>
  (value, at, issues) => {
    if (typeof value !== 'string' || !pattern.test(value)) issues.push(`${at} must be ${what}`);
  };
const oneOf =
  (values: readonly unknown[]): Check =>
  (value, at, issues) => {
    if (!values.includes(value)) issues.push(`${at} must be one of ${values.join(', ')}`);
  };
const integer =
  (min: number, max = Number.MAX_SAFE_INTEGER): Check =>
  (value, at, issues) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
      issues.push(`${at} must be a whole number from ${min} to ${max}`);
  };
const milliseconds: Check = (value, at, issues) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    issues.push(`${at} must be a time in milliseconds`);
};
const flag: Check = (value, at, issues) => {
  if (typeof value !== 'boolean') issues.push(`${at} must be true or false`);
};
const list =
  (item: Check): Check =>
  (value, at, issues) => {
    if (!Array.isArray(value)) issues.push(`${at} must be a list`);
    else value.forEach((entry, index) => item(entry, `${at}[${index}]`, issues));
  };
/** Exact fields: an unknown one could carry what the bundle must not, such as a run token. */
const object =
  (required: Record<string, Check>, optional: Record<string, Check> = {}): Check =>
  (value, at, issues) => {
    if (!isRecord(value)) {
      issues.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(value))
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key))
        issues.push(`${at}.${key} is not a bundle field`);
    for (const [key, check] of Object.entries(required)) check(value[key], `${at}.${key}`, issues);
    for (const [key, check] of Object.entries(optional))
      if (value[key] !== undefined) check(value[key], `${at}.${key}`, issues);
  };

const blob = (types: readonly string[], maxBytes: number): Check =>
  object({
    sha256: match(DIGEST, 'a sha256 in hex'),
    mediaType: oneOf(types),
    bytes: integer(1, maxBytes),
  });
const still = blob(EVIDENCE_IMAGE_TYPES, EVIDENCE_REVIEW_BUDGETS.bundleBytes);
const verdict = oneOf(EVIDENCE_VERDICTS);

const clip: Check = (value, at, issues) => {
  object(
    {
      video: blob(EVIDENCE_VIDEO_TYPES, EVIDENCE_REVIEW_BUDGETS.clipBytes),
      startMs: milliseconds,
      endMs: milliseconds,
    },
    { gifPreview: blob(['image/gif'], EVIDENCE_REVIEW_BUDGETS.gifBytes) },
  )(value, at, issues);
  if (!isRecord(value)) return;
  const length = Number(value.endMs) - Number(value.startMs);
  if (!(length > 0 && length <= EVIDENCE_REVIEW_BUDGETS.clipMs))
    issues.push(`${at} must last at most ${EVIDENCE_REVIEW_BUDGETS.clipMs} ms`);
};

const shape = object({
  schema: oneOf([EVIDENCE_REVIEW_BUNDLE_SCHEMA]),
  task: object(
    { initialAsk: text(20_000) },
    { source: object({ kind: oneOf(['issue', 'note']), ref: text(500) }) },
  ),
  repo: object(
    {
      name: match(REPO, 'an owner/name repository'),
      baseSha: match(COMMIT, 'a full commit SHA'),
      headSha: match(COMMIT, 'a full commit SHA'),
    },
    { prNumber: integer(1) },
  ),
  run: object({ id: text(200), recipe: text(500), endedAt: text(40), producer: text(200) }),
  criteria: list(
    object({
      id: text(200),
      text: text(5_000),
      registration: oneOf(['registered', 'derived']),
      verdict,
      cases: list(
        object(
          {
            id: text(200),
            label: text(5_000),
            verdict,
            expectations: list(object({ text: text(5_000), ok: flag, traceIndex: integer(0) })),
            stills: list(still),
          },
          { clip, note: text(5_000) },
        ),
      ),
      counts: object({
        proven: integer(0),
        failed: integer(0),
        missing: integer(0),
        scopeReview: integer(0),
      }),
    }),
  ),
  story: list(
    object({
      traceIndex: integer(0),
      nodeId: text(500),
      action: text(200),
      intent: text(5_000, true),
      ok: flag,
      proves: list(text(200)),
      stills: list(still),
      atMs: (value, at, issues) => {
        if (value !== null) milliseconds(value, at, issues);
      },
    }),
  ),
  policy: object({ mode: oneOf(EVIDENCE_PUBLISH_MODES), tier: oneOf(EVIDENCE_ACCESS_TIERS) }),
  redaction: object({ scrubber: text(100), version: integer(1) }),
});

/** What the shape cannot say: verdicts match their cases, and media keeps to its budget. */
function consistencyIssues(bundle: EvidenceReviewBundle): string[] {
  const issues: string[] = [];
  // Positions, not ids: an id can be what the builder refused, and messages reach logs.
  const repeats = (ids: readonly string[]) => new Set(ids).size !== ids.length;
  // The PR table collapses spaces, so ids it would print alike are one id.
  if (repeats(bundle.criteria.map((criterion) => criterion.id.replace(/\s+/gu, ' ').trim())))
    issues.push('criteria repeats an id');
  if (Number.isNaN(Date.parse(bundle.run.endedAt))) issues.push('run.endedAt must be an ISO time');
  for (const [index, criterion] of bundle.criteria.entries()) {
    const at = `criteria[${index}]`;
    if (repeats(criterion.cases.map((entry) => entry.id))) issues.push(`${at} repeats a case id`);
    if (
      criterion.cases.some(
        (entry) => entry.verdict === 'proven' && entry.expectations.some((item) => !item.ok),
      )
    )
      issues.push(`${at} has a proven case with a failed check`);
    const expected: EvidenceVerdict = reduceEvidenceVerdict(criterion.cases);
    if (criterion.verdict !== expected)
      issues.push(`${at} says ${criterion.verdict}, but its cases make it ${expected}`);
    const counts = countEvidenceCases(criterion.cases);
    if (
      counts.proven !== criterion.counts.proven ||
      counts.failed !== criterion.counts.failed ||
      counts.missing !== criterion.counts.missing ||
      counts.scopeReview !== criterion.counts.scopeReview
    )
      issues.push(`${at} counts do not match its cases`);
    if (bundle.policy.mode === 'stills' && criterion.cases.some((entry) => entry.clip))
      issues.push(`${at} has a clip in stills mode`);
  }
  const refs = evidenceBundleBlobRefs(bundle);
  if (bundle.policy.mode === 'off' && refs.length) issues.push('mode off names media');
  const blobs = new Map<string, EvidenceBlobRef>();
  for (const ref of refs) {
    const known = blobs.get(ref.sha256) ?? ref;
    if (known.bytes !== ref.bytes || known.mediaType !== ref.mediaType)
      issues.push(`blob ${ref.sha256} is described in two ways`);
    blobs.set(ref.sha256, known);
  }
  const total = evidenceBundleBytes(bundle);
  if (total > EVIDENCE_REVIEW_BUDGETS.bundleBytes)
    issues.push(`bundle is ${total} bytes; the limit is ${EVIDENCE_REVIEW_BUDGETS.bundleBytes}`);
  return issues;
}

/** Every problem with a bundle, empty when a reviewer can trust what it says about itself. */
export function evidenceReviewBundleIssues(value: unknown): string[] {
  const issues: string[] = [];
  shape(value, 'bundle', issues);
  // The shape check above covers every field the consistency rules read.
  return issues.length ? issues : consistencyIssues(value as EvidenceReviewBundle);
}

/** Fail closed before a bundle is written, published or rendered. */
export function assertEvidenceReviewBundle(value: unknown): asserts value is EvidenceReviewBundle {
  const issues = evidenceReviewBundleIssues(value);
  if (issues.length)
    throw Object.assign(new Error(`Invalid evidence bundle: ${issues.slice(0, 10).join('; ')}`), {
      code: 'EVIDENCE_BUNDLE_INVALID',
      issues,
    });
}
