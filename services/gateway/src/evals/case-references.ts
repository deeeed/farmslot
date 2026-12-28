// case-references.ts — operator-only facts of the original change, read from the reference
// packages stored cases point to. They leave the gateway only beside a dataset, never in a trial.
import path from 'node:path';

import {
  type EvalCaseReference,
  type EvalDatasetCase,
  externalHttpUrl,
  type ResultPackageManifest,
} from '@farmslot/protocol';

import { readResultPackageManifest } from './package-store.js';

type ReferencedCase = Pick<
  EvalDatasetCase,
  'caseId' | 'referencePackagePath' | 'referencePackageHash'
>;

/** Read once per package: a package never changes under the hash its case recorded. */
const known = new Map<string, EvalCaseReference>();

function referenceOf({ source, baseline, head, diff }: ResultPackageManifest): EvalCaseReference {
  const merged = source.kind === 'merged-pr' ? source : undefined;
  const pinned = merged ?? (source.kind === 'git-ref' ? source : undefined);
  const facts: EvalCaseReference = {
    url: externalHttpUrl(merged?.url) ?? undefined,
    baseSha: pinned?.baseSha ?? baseline?.baseSha ?? diff.baseSha,
    mergeCommitSha: merged?.mergeCommitSha,
    headRef: pinned?.headRef ?? head?.headRef ?? diff.headRef,
    mergedAt: merged?.mergedAt,
    ...(diff.available
      ? { diff: { files: diff.files, additions: diff.additions, deletions: diff.deletions } }
      : {}),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}

async function readReference(entry: ReferencedCase): Promise<EvalCaseReference | undefined> {
  const { referencePackagePath: file, referencePackageHash: hash } = entry;
  if (!file || !path.isAbsolute(file)) return undefined;
  const key = hash && `${file}\0${hash}`;
  const held = key ? known.get(key) : undefined;
  if (held) return held;
  let manifest: ResultPackageManifest;
  try {
    manifest = await readResultPackageManifest(file);
  } catch {
    // Packages are pruned, or written by another machine. The case stands without these facts.
    return undefined;
  }
  // A package rewritten since is not the one this case was stored with.
  if (hash && manifest.packageHash !== hash) return undefined;
  const reference = referenceOf(manifest);
  if (key) known.set(key, reference);
  return reference;
}

export async function evalCaseReferences(
  cases: readonly ReferencedCase[],
): Promise<Record<string, EvalCaseReference>> {
  const read = await Promise.all(
    cases.map(async (entry) => [entry.caseId, await readReference(entry)] as const),
  );
  return Object.fromEntries(
    read.flatMap(([caseId, reference]) => (reference ? [[caseId, reference]] : [])),
  );
}
