import { isRecord } from '../recipe/common.js';

import type { EvidenceBlobRef } from './evidence-review-bundle.js';

// ADR-082 Layer 2: where a finished evidence bundle goes, and who can read it there.

export const EVIDENCE_PUBLISH_MODES = ['off', 'stills', 'clips'] as const;
export type EvidencePublishMode = (typeof EVIDENCE_PUBLISH_MODES)[number];

/** Who can read a publication. The host enforces it; Farmslot never runs reviewer auth. */
export const EVIDENCE_ACCESS_TIERS = ['public', 'org', 'signed'] as const;
export type EvidenceAccessTier = (typeof EVIDENCE_ACCESS_TIERS)[number];

/** A folder, or with no `dir` the operator's Farmslot Drops. */
export interface EvidenceLocalDropSink {
  kind: 'local-drop';
  /** Absolute, or relative to the project root. */
  dir?: string;
  /** Where a web host serves `dir`. */
  publicUrl?: string;
}

/** An artifact service that takes `PUT <url>/<key>` and answers `HEAD` with a bearer credential. */
export interface EvidenceHttpSink {
  kind: 'http';
  url: string;
  /** Where reviewers read what `url` stored; defaults to `url`. */
  publicUrl?: string;
}

/** Any S3 API: AWS by `region`, or R2 and MinIO by `endpoint`. */
export interface EvidenceS3Sink {
  kind: 's3';
  bucket: string;
  region?: string;
  /** The bucket goes in the path after it. */
  endpoint?: string;
  prefix?: string;
  /** Where reviewers read the bucket's root; `prefix` is added. Defaults to the bucket's S3 URL. */
  publicUrl?: string;
}

export type EvidenceSinkConfig = EvidenceLocalDropSink | EvidenceHttpSink | EvidenceS3Sink;

/** `project.json` `evidence.publish`. */
export interface EvidencePublishConfig {
  mode?: EvidencePublishMode;
  tier?: EvidenceAccessTier;
  sink?: EvidenceSinkConfig;
  /** The stored credential's name, never its value. */
  credential?: string;
  /** Opt in to one GIF for the PR comment; `clips` mode only. */
  gifPreview?: boolean;
  /** Required to publish a private repository's evidence where anyone can read it. */
  allowPublicFromPrivate?: boolean;
}

export interface ProjectEvidenceConfig {
  publish?: EvidencePublishConfig;
}

export interface EvidencePublishPolicy {
  mode: EvidencePublishMode;
  tier: EvidenceAccessTier;
  sink: EvidenceSinkConfig;
  credential?: string;
  gifPreview: boolean;
  allowPublicFromPrivate: boolean;
}

export interface EvidencePublication {
  sink: EvidencePublisher['kind'];
  bundleId: string;
  /** The static page. */
  reviewUrl: string;
  /** `bundle.json`; absent when the sink keeps one self-contained page. */
  bundleUrl?: string;
  /** Signed tier only. */
  expiresAt?: string;
}

/**
 * A sink secret, and each part of it between colons, is at least this long: the scrubbers leave
 * shorter values alone, so one could reach a page unseen. The store and every publisher check it.
 */
export const EVIDENCE_SINK_SECRET_MIN_PART = 8;

/** Why a sink secret cannot be used, or undefined. Never repeats any part of it. */
export function evidenceSinkSecretIssue(value: string): string | undefined {
  if (!/^[\x21-\x7e]+$/u.test(value))
    return 'The secret must be one line of printable ASCII, without spaces.';
  if (value.split(':').some((part) => part.length < EVIDENCE_SINK_SECRET_MIN_PART))
    return `The secret, and each part of it between colons, needs at least ${EVIDENCE_SINK_SECRET_MIN_PART} characters.`;
  return undefined;
}

/** One sink. `publishEvidence` uploads the blobs a page names before the page. */
export interface EvidencePublisher {
  readonly kind: 's3' | 'http' | 'local-drop' | 'github-artifacts-repo';
  readonly tiers: readonly EvidenceAccessTier[];
  has(sha256: string): Promise<boolean>;
  /** The legacy sink also takes the media types a bundle does not, so the type is any. */
  putBlob(
    ref: Omit<EvidenceBlobRef, 'mediaType'> & { mediaType: string },
    bytes: Uint8Array,
  ): Promise<void>;
  /** Whether the bundle's page is already readable. */
  hasPage(bundleId: string): Promise<boolean>;
  /** Stores the files in order; `index.html` comes last, so a listed page is complete. */
  putPage(bundleId: string, files: ReadonlyMap<string, Uint8Array>): Promise<void>;
  resolve(bundleId: string): Promise<EvidencePublication>;
}

const PUBLISH_FIELDS = [
  'mode',
  'tier',
  'sink',
  'credential',
  'gifPreview',
  'allowPublicFromPrivate',
];
const SINK_FIELDS: Record<EvidenceSinkConfig['kind'], readonly string[]> = {
  'local-drop': ['kind', 'dir', 'publicUrl'],
  http: ['kind', 'url', 'publicUrl'],
  s3: ['kind', 'bucket', 'region', 'endpoint', 'prefix', 'publicUrl'],
};
/**
 * Tiers each sink can carry. None offers `signed` yet: a signature on the page does not cover the
 * stills and clips it links, so a private bucket would open the page and refuse its media.
 */
export const EVIDENCE_SINK_TIERS: Record<
  EvidenceSinkConfig['kind'],
  readonly EvidenceAccessTier[]
> = {
  'local-drop': ['public', 'org'],
  http: ['public', 'org'],
  s3: ['public', 'org'],
};
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
const REGION = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PREFIX = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)+$/u;
const CREDENTIAL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function fail(field: string, why: string): never {
  throw Object.assign(new Error(`evidence.publish${field} ${why}`), {
    code: 'PROJECT_EVIDENCE_INVALID',
  });
}

/** An origin and path with no login, query or fragment; plain http only on loopback. */
function isSinkUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return (
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
    !url.username &&
    !url.password &&
    !/[?#]/u.test(value)
  );
}

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && value.length > 0;

function assertS3Sink(sink: Record<string, unknown>): void {
  if (typeof sink.bucket !== 'string' || !BUCKET.test(sink.bucket))
    fail('.sink.bucket', 'must be an S3 bucket name');
  if (sink.region !== undefined && (typeof sink.region !== 'string' || !REGION.test(sink.region)))
    fail('.sink.region', 'must be a region');
  if (sink.region === undefined && sink.endpoint === undefined)
    fail('.sink', 'needs a region (AWS) or an endpoint (R2, MinIO)');
  if (sink.prefix !== undefined && (typeof sink.prefix !== 'string' || !PREFIX.test(sink.prefix)))
    fail('.sink.prefix', 'must be relative folders ending in /');
}

function assertSink(sink: unknown): asserts sink is EvidenceSinkConfig {
  if (!isRecord(sink)) fail('.sink', 'must be an object');
  const kind = sink.kind;
  if (kind === 'github-artifacts-repo')
    fail('.sink.kind', 'cannot name the legacy sink; project.json artifacts_repo still selects it');
  if (kind !== 'local-drop' && kind !== 'http' && kind !== 's3')
    fail('.sink.kind', 'must be local-drop, http or s3');
  for (const key of Object.keys(sink))
    if (!SINK_FIELDS[kind].includes(key)) fail(`.sink.${key}`, `is not a ${kind} field`);
  for (const key of ['url', 'publicUrl', 'endpoint'])
    if (sink[key] !== undefined && !isSinkUrl(sink[key]))
      fail(`.sink.${key}`, 'must be an https URL without a login, query or fragment');
  if (kind === 'http' && sink.url === undefined) fail('.sink.url', 'is required');
  if (kind === 'local-drop') {
    if (sink.dir !== undefined && !isText(sink.dir)) fail('.sink.dir', 'must be a folder path');
    if (sink.publicUrl !== undefined && sink.dir === undefined)
      fail('.sink.publicUrl', 'needs sink.dir');
  }
  if (kind === 's3') assertS3Sink(sink);
}

/** Validate `project.json` `evidence` before anything is built or sent. */
export function validateProjectEvidenceConfig(
  value: unknown,
): asserts value is ProjectEvidenceConfig {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'publish'))
    throw Object.assign(new Error('evidence accepts only publish'), {
      code: 'PROJECT_EVIDENCE_INVALID',
    });
  const publish = value.publish;
  if (publish === undefined) return;
  if (!isRecord(publish)) fail('', 'must be an object');
  for (const key of Object.keys(publish))
    if (!PUBLISH_FIELDS.includes(key)) fail(`.${key}`, 'is not a known field');
  if (publish.mode !== undefined && !EVIDENCE_PUBLISH_MODES.some((mode) => mode === publish.mode))
    fail('.mode', `must be ${EVIDENCE_PUBLISH_MODES.join(', ')}`);
  const tier = EVIDENCE_ACCESS_TIERS.find(
    (entry) => entry === (publish.tier === undefined ? 'org' : publish.tier),
  );
  if (!tier) fail('.tier', `must be ${EVIDENCE_ACCESS_TIERS.join(', ')}`);
  for (const key of ['gifPreview', 'allowPublicFromPrivate'])
    if (publish[key] !== undefined && typeof publish[key] !== 'boolean')
      fail(`.${key}`, 'must be true or false');
  if (publish.gifPreview === true && publish.mode !== 'clips')
    fail('.gifPreview', 'needs mode clips');
  if (
    publish.credential !== undefined &&
    (typeof publish.credential !== 'string' || !CREDENTIAL.test(publish.credential))
  )
    fail('.credential', 'must be a stored credential name');
  const sink = publish.sink === undefined ? { kind: 'local-drop' } : publish.sink;
  assertSink(sink);
  if (!EVIDENCE_SINK_TIERS[sink.kind].includes(tier))
    fail('.tier', `${tier} is not available from a ${sink.kind} sink`);
  if (sink.kind !== 'local-drop' && publish.credential === undefined)
    fail('.credential', `is required for a ${sink.kind} sink`);
}

/** A project that configures nothing gets stills, for its own org, in Farmslot Drops. */
export function resolveEvidencePublishPolicy(
  config: ProjectEvidenceConfig | undefined,
  overrides: { mode?: EvidencePublishMode } = {},
): EvidencePublishPolicy {
  const publish = config?.publish ?? {};
  const mode = overrides.mode ?? publish.mode ?? 'stills';
  return {
    mode,
    tier: publish.tier ?? 'org',
    sink: publish.sink ?? { kind: 'local-drop' },
    ...(publish.credential ? { credential: publish.credential } : {}),
    gifPreview: mode === 'clips' && publish.gifPreview === true,
    allowPublicFromPrivate: publish.allowPublicFromPrivate === true,
  };
}

/**
 * Refuse a public publication of a private repository unless the project opted in. Unknown
 * visibility counts as private. Returns the flag to show the operator when the opt-in applied.
 */
export function assertEvidenceTierAllowed(
  policy: Pick<EvidencePublishPolicy, 'tier' | 'allowPublicFromPrivate'>,
  visibility: 'public' | 'private' | 'unknown',
): { publicFromPrivate: boolean } {
  if (policy.tier !== 'public' || visibility === 'public') return { publicFromPrivate: false };
  if (!policy.allowPublicFromPrivate)
    throw Object.assign(
      new Error(
        `Public evidence from a repository with ${visibility} visibility needs evidence.publish.allowPublicFromPrivate: true`,
      ),
      { code: 'EVIDENCE_PUBLIC_FROM_PRIVATE' },
    );
  return { publicFromPrivate: true };
}
