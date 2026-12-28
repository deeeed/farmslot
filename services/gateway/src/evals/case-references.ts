// case-references.ts — operator-only facts of the original change, read from the reference
// packages stored cases point to. They leave the gateway only beside a dataset, never in a trial.
import { stat } from 'node:fs/promises';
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

interface StoredPackage {
  /** Tells a file replaced since from the one that was read. */
  stamp: string;
  hash?: string;
  /** Absent when the file is no valid package. */
  reference?: EvalCaseReference;
}
const known = new Map<string, StoredPackage>();
const reading = new Map<string, Promise<StoredPackage | undefined>>();

/** Packages checked at once, over all requests: a dataset list asks for every dataset together. */
const READS = 8;
let active = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  if (active >= READS) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await read();
  } finally {
    const next = waiting.shift();
    // A waiting read takes over this place, so the count stands.
    if (next) next();
    else active--;
  }
}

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

async function readPackage(file: string): Promise<StoredPackage | undefined> {
  let stamp: string;
  try {
    const { ino, size, mtimeMs, ctimeMs } = await stat(file);
    stamp = [ino, size, mtimeMs, ctimeMs].join(':');
  } catch {
    // Packages are pruned, or written by another machine. The case stands without these facts.
    known.delete(file);
    return undefined;
  }
  const held = known.get(file);
  if (held?.stamp === stamp) return held;
  let read: StoredPackage;
  try {
    const manifest = await readResultPackageManifest(file);
    read = { stamp, hash: manifest.packageHash, reference: referenceOf(manifest) };
  } catch {
    // Damaged, or no package at all: nothing to show until the file changes.
    read = { stamp };
  }
  known.set(file, read);
  return read;
}

/** What the file holds now. Cases and requests that ask for it together share one read. */
function currentPackage(file: string): Promise<StoredPackage | undefined> {
  const pending = reading.get(file);
  if (pending) return pending;
  const read = inTurn(() => readPackage(file)).finally(() => reading.delete(file));
  reading.set(file, read);
  return read;
}

async function readReference(entry: ReferencedCase): Promise<EvalCaseReference | undefined> {
  const { referencePackagePath: file, referencePackageHash: hash } = entry;
  if (!file || !path.isAbsolute(file)) return undefined;
  const found = await currentPackage(file);
  // A package rewritten since is not the one this case was stored with.
  return hash && found?.hash !== hash ? undefined : found?.reference;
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
