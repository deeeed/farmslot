import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { atomicJson, readOptional } from './io.js';
import { retentionFile } from './settings.js';
import type { RunBundleMigration } from './types.js';

export function migrationFile(runsDir: string): string {
  return path.join(runsDir, 'bundle-store-migration.json');
}

export async function readMigration(runsDir: string): Promise<RunBundleMigration | undefined> {
  const raw = await readOptional(migrationFile(runsDir));
  if (!raw) return undefined;
  const journal: RunBundleMigration = JSON.parse(raw);
  if (journal.version !== 1 || journal.store.runsDir !== runsDir || !path.isAbsolute(journal.home))
    throw new Error('Invalid run bundle migration journal.');
  return journal;
}

export async function finishRunBundleMigration(journal: RunBundleMigration): Promise<void> {
  if (!journal.settings) throw new Error('Verified run bundle migration has no settings.');
  const owner = await readFile(path.join(journal.store.root, 'store.json'), 'utf8');
  if (JSON.stringify(JSON.parse(owner)) !== JSON.stringify(journal.store))
    throw new Error('Migrated run bundle store pairing changed.');
  // Two files cannot share a rename. The flushed journal is the commit point: every opener
  // rolls a verified transaction forward under the same lock before reading either file.
  await atomicJson(retentionFile(journal.home), journal.settings);
  await atomicJson(path.join(journal.store.runsDir, 'bundle-store.json'), journal.store);
  await atomicJson(migrationFile(journal.store.runsDir), { ...journal, phase: 'complete' });
}
