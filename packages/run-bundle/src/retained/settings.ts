import { readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { isRecord, type RunBundleRetentionPolicy } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { statsStamp } from './io.js';
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_RUN_BUNDLE_RETENTION,
  DEFAULT_RUN_BUNDLE_SPOOL_BYTES,
  DEFAULT_RUN_RETENTION_DAYS,
  hasCode,
  type RunBundleRetentionSettings,
} from './types.js';

export function absoluteStoreRoot(root: string): string {
  const expanded =
    root === '~' ? homedir() : root.startsWith('~/') ? path.join(homedir(), root.slice(2)) : root;
  if (!path.isAbsolute(expanded)) throw new Error('runBundleRetention.storeRoot must be absolute.');
  return path.resolve(expanded);
}

interface CachedRetentionDocument {
  stamp: string;
  trusted: boolean;
  document: Record<string, unknown>;
}

const retentionDocuments = new Map<string, CachedRetentionDocument>();

/** The settings file, in the farm config directory: the home itself on the legacy layout. */
export const retentionFile = (home: string) =>
  path.join(resolveFarmPaths({ home, role: 'node' }).config, 'run-bundle-retention.json');

export function retentionDocument(home: string): Record<string, unknown> {
  const file = retentionFile(home);
  try {
    const now = Date.now();
    const stamp = statsStamp(statSync(file), now);
    const cached = retentionDocuments.get(file);
    if (cached?.trusted && cached.stamp === stamp.key) return cached.document;
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(value) || !isRecord(value.runBundleRetention))
      throw new Error('Invalid runBundleRetention settings.');
    retentionDocuments.set(file, {
      stamp: stamp.key,
      // A recent stamp can hide a second write on a coarse-timestamp filesystem.
      trusted: !stamp.racy,
      document: value,
    });
    return value;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      retentionDocuments.delete(file);
      return { runBundleRetention: {} };
    }
    throw error;
  }
}

/** Configuration stays in the owning home even when the heavy store lives on another volume. */
export function runBundleRetentionSettings(home: string): RunBundleRetentionSettings {
  const document = retentionDocument(home);
  const settings = document.runBundleRetention;
  if (!isRecord(settings)) throw new Error('Invalid runBundleRetention settings.');
  const policy = { ...DEFAULT_RUN_BUNDLE_RETENTION };
  for (const key of Object.keys(policy) as Array<keyof RunBundleRetentionPolicy>) {
    const value = settings[key];
    if (value === undefined) continue;
    if (typeof value !== 'number') throw new Error(`Invalid runBundleRetention.${key}`);
    policy[key] = value;
  }
  if (settings.storeRoot !== undefined && typeof settings.storeRoot !== 'string')
    throw new Error('Invalid runBundleRetention.storeRoot.');
  // Only an absent key takes the default; an explicit null is invalid like any other non-number.
  const runRetentionDays =
    settings.runRetentionDays === undefined
      ? DEFAULT_RUN_RETENTION_DAYS
      : settings.runRetentionDays;
  if (
    typeof runRetentionDays !== 'number' ||
    !Number.isFinite(runRetentionDays) ||
    runRetentionDays <= 0
  )
    throw new Error('Invalid runBundleRetention.runRetentionDays: a positive number of days.');
  const archiveRetentionDays =
    settings.archiveRetentionDays === undefined
      ? DEFAULT_ARCHIVE_RETENTION_DAYS
      : settings.archiveRetentionDays;
  if (
    typeof archiveRetentionDays !== 'number' ||
    !Number.isFinite(archiveRetentionDays) ||
    archiveRetentionDays < 0
  )
    throw new Error(
      'Invalid runBundleRetention.archiveRetentionDays: a number of days, or 0 to keep archives forever.',
    );
  const maxSpoolBytes = settings.maxSpoolBytes ?? DEFAULT_RUN_BUNDLE_SPOOL_BYTES;
  if (
    typeof maxSpoolBytes !== 'number' ||
    !Number.isSafeInteger(maxSpoolBytes) ||
    maxSpoolBytes <= 0
  )
    throw new Error('Invalid runBundleRetention.maxSpoolBytes: a positive number of bytes.');
  return {
    policy,
    runRetentionDays,
    archiveRetentionDays,
    maxSpoolBytes,
    ...(settings.storeRoot === undefined
      ? {}
      : { storeRoot: absoluteStoreRoot(settings.storeRoot) }),
  };
}

export async function assertStoreRootParent(root: string): Promise<void> {
  try {
    if ((await stat(root)).isDirectory()) return;
    throw new Error(`Run bundle configured root is not a directory: ${root}`);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  try {
    if ((await stat(path.dirname(root))).isDirectory()) return;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
  throw new Error(
    `Run bundle configured root ${root} has a missing parent; is its volume mounted?`,
  );
}
