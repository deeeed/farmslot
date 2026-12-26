import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { isTerminalRunStatus } from '@farmslot/protocol';
import { parseRunRecordFile } from '@farmslot/run-bundle';

import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { noteReviewWorkspaceRetirement } from '../../review-workspaces/storage-use.js';
import { noteCostAccountingWrite } from '../cost-accounting-revision.js';
import { isLeakedGatewayTestRun } from '../test-run-leak.js';

import { coolRun } from './cold-values.js';
import { isSyntheticLeak, quarantineRunFile, syntheticLeakPurgeEnabled } from './leak-detection.js';
import { normalizePersistedRun } from './normalize.js';
import { ensureDir, runsDirectory } from './paths.js';
import { persistRunBackground } from './persistence.js';
import { runs, syncRunIndexes } from './state.js';

export async function loadAllRuns(): Promise<void> {
  await ensureDir();
  let files: string[];
  try {
    files = await readdir(runsDirectory());
  } catch {
    return;
  }
  let quarantined = 0;
  let skippedSynthetic = 0;
  const ignored: string[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    if (file.includes('.tmp.')) continue; // stray atomic-write artifacts
    try {
      const filePath = path.join(runsDirectory(), file);
      const raw = await readFile(filePath, 'utf-8');
      const run = parseRunRecordFile(file, raw);
      if (!run) {
        ignored.push(file);
        continue;
      }
      if (isLeakedGatewayTestRun(run)) {
        await quarantineRunFile(run.id, filePath, run);
        quarantined++;
        continue;
      }
      if (isSyntheticLeak(run)) {
        if (syntheticLeakPurgeEnabled()) {
          await quarantineRunFile(run.id, filePath, run);
          quarantined++;
          continue;
        }
        skippedSynthetic++;
      }
      const changed = normalizePersistedRun(run);
      noteCostAccountingWrite(run);
      if (isTerminalRunStatus(run.status)) coolRun(run);
      const previous = runs.get(run.id);
      runs.set(run.id, run);
      syncRunIndexes(run);
      noteReviewWorkspaceRetirement(run, true);
      publishRunResources(
        captureRunResources(run),
        previous ? captureRunResources(previous) : undefined,
      );
      if (changed) {
        persistRunBackground(run, 'load migration');
      }
    } catch {
      console.warn(`[run-store] failed to load ${file}`);
    }
  }
  if (ignored.length > 0)
    console.log(
      `[run-store] ignored ${ignored.length} non-run JSON file(s): ${ignored.join(', ')}`,
    );
  if (quarantined > 0) console.log(`[run-store] quarantined ${quarantined} synthetic/leaked runs`);
  if (skippedSynthetic > 0)
    console.warn(
      `[run-store] found ${skippedSynthetic} synthetic/leaked run(s); set FARMSLOT_PURGE_SYNTHETIC_LEAKS=1 and restart to quarantine them`,
    );
  console.log(`[run-store] loaded ${runs.size} runs from disk`);
}
