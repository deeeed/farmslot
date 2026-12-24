import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { type EvalExperimentManifest, isEvalExperimentManifest } from '@farmslot/protocol';

import { writeAtomicText } from '../core/atomic-json.js';

import { directoryLease } from './write-lease.js';

export async function readEvalExperimentManifest(
  filePath: string,
): Promise<EvalExperimentManifest> {
  const parsed: unknown = JSON.parse(await readFile(filePath, 'utf-8'));
  if (!isEvalExperimentManifest(parsed)) throw new Error(`Invalid eval manifest: ${filePath}`);
  return parsed;
}

export async function writeEvalExperimentManifest(
  filePath: string,
  manifest: EvalExperimentManifest,
): Promise<void> {
  if (!isEvalExperimentManifest(manifest))
    throw new Error(`Refusing to write invalid eval manifest: ${filePath}`);
  await writeAtomicText(filePath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Change the stored manifest, read again under the experiment's lease: its trials start and end
 * at the same time, and a writer holding an earlier copy would drop another trial's row.
 */
export async function updateEvalExperimentManifest(
  filePath: string,
  change: (latest: EvalExperimentManifest) => Partial<EvalExperimentManifest>,
): Promise<EvalExperimentManifest> {
  const experiment = directoryLease();
  try {
    // eval.experiment.create holds the same directory while it freezes the manifest.
    await experiment.acquire(path.dirname(path.dirname(filePath)));
    const latest = await readEvalExperimentManifest(filePath);
    const next = { ...latest, ...change(latest), updatedAt: new Date().toISOString() };
    await writeEvalExperimentManifest(filePath, next);
    return next;
  } finally {
    experiment.release();
  }
}
