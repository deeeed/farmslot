import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import type { RunArtifactBundleRef, RunBundleManifest } from '@farmslot/protocol';
import { sanitizeRunForBundleExport } from '@farmslot/protocol/runs/portable-bundle';

import { isRunBundleMedia } from '../copy-tree.js';
import { captureDecisionHistoryPrefix, decisionHistoryFile } from '../decision-history.js';
import { sha256Text } from '../hashing.js';

import { publishBundleDirectory, recordBundleBytes } from './charge-cache.js';
import { atomicJson, physicalBytes, readOptional } from './io.js';
import { commitRetainedPayloads } from './payload-completion.js';
import { readRetainedRunBundle } from './reader.js';
import {
  bundleDirectory,
  type CaptureIntent,
  captureIntentsDirectory,
  type MaterializeRunBundleRequest,
  type RunBundleStore,
} from './types.js';

/**
 * An earlier capture could pair acquired media's digest with a stale staging copy's size. Its
 * payload then never completes, so resuming that bundle fails the same way on every retry.
 */
function hasStaleMediaSize(
  request: MaterializeRunBundleRequest,
  manifest: RunBundleManifest,
  directory: string,
): boolean {
  if (!request.acquireMedia) return false;
  return request.artifacts.some((artifact) => {
    if (!isRunBundleMedia(artifact.path) || !artifact.sha256 || artifact.sizeBytes === undefined)
      return false;
    const key = `tasks/${request.run.id}/${artifact.path}`;
    const entry = manifest.entries[key];
    return (
      entry?.sha256 === artifact.sha256.replace(/^sha256:/u, '') &&
      entry.bytes !== artifact.sizeBytes &&
      !existsSync(path.join(directory, key))
    );
  });
}

async function savedIntentHasStaleMediaSize(
  request: MaterializeRunBundleRequest,
  intent: CaptureIntent,
): Promise<boolean> {
  if (!request.acquireMedia || !intent.bundleDigest) return false;
  for (const directory of [
    bundleDirectory(request.store, intent.bundleDigest),
    path.join(request.store.root, 'staging', intent.bundleId),
  ]) {
    const raw = await readOptional(path.join(directory, 'manifest.json'));
    if (raw) return hasStaleMediaSize(request, JSON.parse(raw) as RunBundleManifest, directory);
  }
  return false;
}

async function resolvePriorIntent(
  request: MaterializeRunBundleRequest,
  intentPath: string,
): Promise<string | undefined> {
  const { store, run } = request;
  let prior = await readOptional(intentPath);
  if (prior && (await savedIntentHasStaleMediaSize(request, JSON.parse(prior) as CaptureIntent))) {
    await rm(intentPath, { force: true });
    return undefined;
  }
  if (!prior && request.existingRef) {
    if (request.existingRef.manifestDigest !== request.manifestDigest)
      throw new Error('Existing retained capture has a different output identity.');
    const retained = await readRetainedRunBundle(store, request.existingRef, run.id);
    // A fresh capture replaces it; the earlier bundle stays for references to it.
    if (hasStaleMediaSize(request, retained.manifest, retained.directory)) return undefined;
    const original: CaptureIntent = {
      runId: run.id,
      key: request.captureKey,
      bundleId: retained.manifest.bundleId,
      exportedAt: retained.manifest.exportedAt,
      runJson: '',
      ...(run.engineState?.generation !== undefined
        ? { generation: run.engineState.generation }
        : {}),
      bundleDigest: request.existingRef.bundleDigest,
    };
    await atomicJson(intentPath, original);
    prior = JSON.stringify(original);
  }
  if (prior && store.tier === 'spool') {
    // A flush interrupted between renaming a retired spool bundle out of sha256 and deleting
    // its spool intent leaves an intent naming a bundle the spool no longer holds; clear it so
    // a later outage replaying the same capture key starts a fresh capture cleanly.
    const existingIntent = JSON.parse(prior) as CaptureIntent;
    if (existingIntent.bundleDigest) {
      const destination = bundleDirectory(store, existingIntent.bundleDigest);
      const stage = path.join(store.root, 'staging', existingIntent.bundleId);
      if (
        !(await readOptional(path.join(destination, 'manifest.json'))) &&
        !(await readOptional(path.join(stage, 'manifest.json')))
      ) {
        await rm(intentPath, { force: true });
        prior = undefined;
      }
    }
  }
  return prior;
}

export function captureIntentPath(store: RunBundleStore, runId: string, captureKey: string) {
  return path.join(captureIntentsDirectory(store), `${sha256Text(`${runId}:${captureKey}`)}.json`);
}

/**
 * Whether a capture stopped between its first commit, which saves the run, and its last, which
 * follows the media transfer. Housekeeping removes finished intents, so none means finished.
 */
export async function isCaptureUnfinished(
  store: RunBundleStore,
  runId: string,
  captureKey: string,
): Promise<boolean> {
  const raw = await readOptional(captureIntentPath(store, runId, captureKey));
  return raw !== undefined && (JSON.parse(raw) as CaptureIntent).committed !== true;
}

export async function loadOrCreateCaptureIntent(
  request: MaterializeRunBundleRequest,
  intentPath: string,
): Promise<{ intent: CaptureIntent; historyFile: string }> {
  const { store, run } = request;
  const prior = await resolvePriorIntent(request, intentPath);
  const liveHistory = decisionHistoryFile(path.join(store.runsDir, `${run.id}.json`));
  const historyFile = existsSync(liveHistory)
    ? liveHistory
    : decisionHistoryFile(path.join(store.runsDir, 'archive', `${run.id}.json`));
  if (!prior && run.decisionHistoryCount && !existsSync(historyFile))
    throw new Error(`Decision history missing for run ${run.id}`);
  const historyPrefix =
    !prior && existsSync(historyFile) ? captureDecisionHistoryPrefix(historyFile) : undefined;
  const intent: CaptureIntent = prior
    ? JSON.parse(prior)
    : {
        runId: run.id,
        key: request.captureKey,
        bundleId: randomUUID(),
        exportedAt: new Date().toISOString(),
        runJson: `${JSON.stringify(
          {
            ...sanitizeRunForBundleExport(run, 'reference'),
            ...(historyPrefix
              ? { decisionHistoryCount: historyPrefix.toString('utf8').split('\n').length - 1 }
              : {}),
          },
          null,
          2,
        )}\n`,
        ...(historyPrefix ? { decisionHistoryBytes: historyPrefix.byteLength } : {}),
        ...(run.engineState?.generation !== undefined
          ? { generation: run.engineState.generation }
          : {}),
      };
  if (intent.key !== request.captureKey) throw new Error('Run bundle capture intent changed.');
  if (!prior) await atomicJson(intentPath, intent);
  return { intent, historyFile };
}

export async function resumeExistingCapture(
  request: MaterializeRunBundleRequest,
  intent: CaptureIntent,
  intentPath: string,
  taskKey: string,
) {
  const { store, run } = request;
  const bundleDigest = intent.bundleDigest!;
  const ref: RunArtifactBundleRef = {
    storeId: store.id,
    bundleDigest,
    taskKey,
    manifestDigest: request.manifestDigest,
  };
  const destination = bundleDirectory(store, bundleDigest);
  if (!(await readOptional(path.join(destination, 'manifest.json')))) {
    const stage = path.join(store.root, 'staging', intent.bundleId);
    const raw = await readFile(path.join(stage, 'manifest.json'), 'utf8');
    if (sha256Text(raw) !== bundleDigest)
      throw new Error('Interrupted retained capture is corrupt.');
    await recordBundleBytes(store, bundleDigest, await physicalBytes(stage));
    await publishBundleDirectory(store, bundleDigest, stage, destination);
  }
  const retained = await readRetainedRunBundle(store, ref, run.id);
  const missingData = await commitRetainedPayloads(request, ref, retained.manifest);
  intent.committed = false;
  intent.runJson = '';
  await atomicJson(intentPath, intent);
  await rm(path.join(store.root, 'reservations', `${run.id}.json`), { force: true });
  return { ref, manifest: retained.manifest, missingData };
}
