// ADR-082 Layer 2: place a bundle, its blobs and its page in one sink, readable or not at all.
import { createHash } from 'node:crypto';

import {
  assertEvidenceReviewBundle,
  assertEvidenceTierAllowed,
  canonicalEvidenceBundleJson,
  EVIDENCE_SINK_TIERS,
  type EvidenceBlobRef,
  evidenceBundleBlobs,
  evidenceBundleId,
  type EvidencePublication,
  type EvidencePublisher,
  type EvidencePublishPolicy,
  type EvidenceReviewBundle,
  evidenceSinkSecretIssue,
} from '@farmslot/protocol';

import {
  directoryStore,
  type EvidenceObjectStore,
  httpStore,
  REQUEST_TIMEOUT_MS,
} from './object-store.js';
import { renderEvidenceReviewPage } from './review-page.js';
import { parseS3Credential, s3Store } from './s3-store.js';

const BUNDLE_ID = /^sha256:([0-9a-f]{64})$/u;

export const evidenceBlobKey = (sha256: string): string => `blobs/sha256/${sha256}`;
export function evidencePageKey(bundleId: string, file: string): string {
  const hex = BUNDLE_ID.exec(bundleId)?.[1];
  if (!hex) throw new Error(`Not an evidence bundle id: ${bundleId}`);
  return `bundles/${hex}/${file}`;
}
/** A blob as the published page links it, so one folder works on any host and path. */
export const evidencePageBlobUrl = (ref: Pick<EvidenceBlobRef, 'sha256'>): string =>
  `../../${evidenceBlobKey(ref.sha256)}`;

const CONTENT_TYPES: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'bundle.json': 'application/json; charset=utf-8',
};

/** The publisher every object sink shares: one key layout over `has` and `put`. */
export function objectStorePublisher(options: {
  kind: EvidencePublisher['kind'];
  tiers: EvidencePublisher['tiers'];
  store: EvidenceObjectStore;
  /** Where a reviewer opens a key. */
  readUrl(key: string): string;
}): EvidencePublisher {
  const { kind, tiers, store, readUrl } = options;
  return {
    kind,
    tiers,
    has: (sha256) => store.has(evidenceBlobKey(sha256)),
    putBlob: (ref, bytes) => store.put(evidenceBlobKey(ref.sha256), bytes, ref.mediaType),
    hasPage: async (bundleId) =>
      (await store.has(evidencePageKey(bundleId, 'bundle.json'))) &&
      store.has(evidencePageKey(bundleId, 'index.html')),
    async putPage(bundleId, files) {
      for (const [name, bytes] of files)
        await store.put(
          evidencePageKey(bundleId, name),
          bytes,
          CONTENT_TYPES[name] ?? 'application/octet-stream',
        );
    },
    resolve: async (bundleId) => ({
      sink: kind,
      bundleId,
      reviewUrl: readUrl(evidencePageKey(bundleId, 'index.html')),
      bundleUrl: readUrl(evidencePageKey(bundleId, 'bundle.json')),
    }),
  };
}

export interface EvidencePublisherHost {
  /** The absolute folder a `local-drop` sink's `dir` names. */
  resolveDir(dir: string): string;
  /** The operator's Farmslot Drops, for a `local-drop` sink without a `dir`. */
  drops?(): EvidencePublisher;
  /** The secret a credential name stands for. Read once, in this process only. */
  credential?(name: string): string | Promise<string>;
}

function unavailable(message: string): never {
  throw Object.assign(new Error(message), { code: 'EVIDENCE_SINK_UNAVAILABLE' });
}

const under = (base: string) => {
  const root = base.endsWith('/') ? base : `${base}/`;
  return (key: string) => `${root}${key}`;
};

/** The publisher a validated policy selects. */
export async function createEvidencePublisher(
  policy: EvidencePublishPolicy,
  host: EvidencePublisherHost,
): Promise<EvidencePublisher> {
  const { sink } = policy;
  const tiers = EVIDENCE_SINK_TIERS[sink.kind];
  if (sink.kind === 'local-drop') {
    if (sink.dir === undefined)
      return host.drops?.() ?? unavailable('Farmslot Drops is not available to this command.');
    const local = directoryStore(host.resolveDir(sink.dir));
    const readUrl = sink.publicUrl ? under(sink.publicUrl) : local.fileUrl;
    return objectStorePublisher({ kind: sink.kind, tiers, store: local, readUrl });
  }
  const name = policy.credential ?? unavailable(`The ${sink.kind} sink names no credential.`);
  if (!host.credential) return unavailable('This command cannot read stored credentials.');
  const credential = await host.credential(name);
  // A host may hand over a secret the store never checked. fetch quotes a header value it cannot
  // send, and the scrubber misses a short one, so either stops here.
  const issue = evidenceSinkSecretIssue(credential);
  if (issue)
    throw Object.assign(new Error(`The credential ${name} cannot be used. ${issue}`), {
      code: 'EVIDENCE_CREDENTIAL_INVALID',
    });
  if (sink.kind === 'http')
    return objectStorePublisher({
      kind: sink.kind,
      tiers,
      store: httpStore(sink.url, credential),
      readUrl: under(sink.publicUrl ?? sink.url),
    });
  return objectStorePublisher({
    kind: sink.kind,
    tiers,
    ...s3Store(sink, parseS3Credential(credential)),
  });
}

const text = new TextEncoder();

/** `bundle.json` and the page that reads it, `index.html` last. */
export function evidenceSiteFiles(bundle: EvidenceReviewBundle): Map<string, Uint8Array> {
  return new Map([
    ['bundle.json', text.encode(canonicalEvidenceBundleJson(bundle))],
    ['index.html', text.encode(renderEvidenceReviewPage(bundle, { blobUrl: evidencePageBlobUrl }))],
  ]);
}

export interface EvidencePublishResult extends EvidencePublication {
  uploadedBlobs: number;
  /** Anyone can now read evidence from a repository not known to be public. */
  publicFromPrivate: boolean;
  /** The page opened without a login. Only the public tier can be checked that way. */
  openedAsReader: boolean;
}

/** What the publisher cannot see for itself. Absent visibility counts as private. */
export interface EvidencePublishAccess {
  repoVisibility?: 'public' | 'private' | 'unknown';
  allowPublicFromPrivate?: boolean;
}

async function openAsReader(reviewUrl: string): Promise<void> {
  const response = await fetch(reviewUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  await response.body?.cancel();
  if (!response.ok)
    throw Object.assign(
      new Error(`The page is stored, but a reader gets ${response.status} from ${reviewUrl}`),
      { code: 'EVIDENCE_PAGE_UNREACHABLE' },
    );
}

/**
 * Upload the blobs the sink lacks, then the page, then check the page is there. A repeat uploads
 * only what the sink has lost since. `blobs` holds bytes by sha256.
 */
export async function publishEvidence(
  bundle: EvidenceReviewBundle,
  blobs: ReadonlyMap<string, Uint8Array>,
  publisher: EvidencePublisher,
  access: EvidencePublishAccess = {},
): Promise<EvidencePublishResult> {
  assertEvidenceReviewBundle(bundle);
  const { tier } = bundle.policy;
  const { publicFromPrivate } = assertEvidenceTierAllowed(
    { tier, allowPublicFromPrivate: access.allowPublicFromPrivate === true },
    access.repoVisibility ?? 'unknown',
  );
  if (!publisher.tiers.includes(tier))
    throw Object.assign(new Error(`The ${publisher.kind} sink cannot publish the ${tier} tier.`), {
      code: 'EVIDENCE_TIER_UNSUPPORTED',
    });
  const id = evidenceBundleId(bundle);
  const refs = evidenceBundleBlobs(bundle);
  // Check every blob before the first upload: a page never names bytes nobody has.
  for (const ref of refs) {
    const bytes = blobs.get(ref.sha256);
    if (
      !bytes ||
      bytes.byteLength !== ref.bytes ||
      createHash('sha256').update(bytes).digest('hex') !== ref.sha256
    )
      throw Object.assign(new Error(`Blob ${ref.sha256} is missing or changed.`), {
        code: 'EVIDENCE_BLOB_MISMATCH',
      });
  }
  let uploadedBlobs = 0;
  for (const ref of refs) {
    if (await publisher.has(ref.sha256)) continue;
    await publisher.putBlob(ref, blobs.get(ref.sha256)!);
    uploadedBlobs += 1;
  }
  if (!(await publisher.hasPage(id))) await publisher.putPage(id, evidenceSiteFiles(bundle));
  if (!(await publisher.hasPage(id)))
    throw Object.assign(new Error('The sink accepted the review page but does not serve it.'), {
      code: 'EVIDENCE_PAGE_UNREACHABLE',
    });
  const publication = await publisher.resolve(id);
  const openedAsReader = tier === 'public' && /^https?:/u.test(publication.reviewUrl);
  if (openedAsReader) await openAsReader(publication.reviewUrl);
  return { ...publication, uploadedBlobs, publicFromPrivate, openedAsReader };
}
