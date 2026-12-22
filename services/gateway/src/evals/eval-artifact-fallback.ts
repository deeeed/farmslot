import { type Run, type RunArtifactBundleRef } from '@farmslot/protocol';
import { type ResolvedRunBundleEntry, resolveRunBundleEntry } from '@farmslot/run-bundle';

import { lazyImport } from '../core/lazy-import.js';

// Imported lazily so callers like methods/filesystem.ts stay safe under partial test module mocks.
const loadRetainedArtifacts = lazyImport(() => import('../run-completion/retained-artifacts.js'));

export function isMissingRetainedEntryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'ENOENT') return true;
  return error.message.startsWith('Artifact was not retained:');
}

function digestMatchesExpected(actualSha256: string, expected: string | null | undefined): boolean {
  if (!expected) return true;
  const normalized = expected.replace(/^sha256:/u, '');
  if (normalized.startsWith('s')) return true;
  return actualSha256.startsWith(normalized);
}

/**
 * Serve a retained run artifact from `ref`, falling back to the frozen blind-eval
 * first-output bundle when a subsequent judge capture replaced the current run bundle
 * without carrying the worker's media forward or holds different bytes for a versioned link.
 */
export async function resolveRetainedRunEntryWithEvalFallback(input: {
  run: Run;
  ref: RunArtifactBundleRef;
  artifactPath: string;
  requested: string;
  allowEvalFallback: boolean;
  expectedDigest?: string | null;
  metadataOnly: boolean;
}): Promise<{ entry: ResolvedRunBundleEntry; ref: RunArtifactBundleRef; artifactPath: string }> {
  const { retainedRunBundleRef, runBundleStoreFor } = await loadRetainedArtifacts();
  const frozenRef = input.allowEvalFallback
    ? input.run.engineState?.evalExperiment?.blind?.firstOutput?.artifactBundle
    : undefined;
  const canTryFrozen = Boolean(frozenRef && frozenRef.bundleDigest !== input.ref.bundleDigest);
  const resolveFrozen = async () => {
    const resolvedRef = retainedRunBundleRef(input.run, undefined, frozenRef!.bundleDigest);
    const entry = await resolveRunBundleEntry({
      store: await runBundleStoreFor(resolvedRef),
      ref: resolvedRef,
      runId: input.run.id,
      path: input.requested,
      metadataOnly: input.metadataOnly,
    });
    if (!digestMatchesExpected(entry.sha256, input.expectedDigest)) {
      throw new Error('This artifact link refers to a different retained snapshot.');
    }
    return { entry, ref: resolvedRef, artifactPath: input.requested };
  };

  let primary: ResolvedRunBundleEntry;
  try {
    primary = await resolveRunBundleEntry({
      store: await runBundleStoreFor(input.ref),
      ref: input.ref,
      runId: input.run.id,
      path: input.artifactPath,
      metadataOnly: input.metadataOnly,
    });
  } catch (error) {
    if (!canTryFrozen || !isMissingRetainedEntryError(error)) throw error;
    return resolveFrozen();
  }
  if (digestMatchesExpected(primary.sha256, input.expectedDigest)) {
    return { entry: primary, ref: input.ref, artifactPath: input.artifactPath };
  }
  if (canTryFrozen) {
    try {
      return await resolveFrozen();
    } catch (error) {
      if (!isMissingRetainedEntryError(error)) throw error;
    }
  }
  throw new Error('This artifact link refers to a different retained snapshot.');
}
