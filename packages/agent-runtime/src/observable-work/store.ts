import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { applyReply, applyResolve, type WorkResolution } from './decisions.js';
import { applyEdit, createSnapshot } from './edits.js';
import { errnoOf, invalid, ioFailure, ObservableWorkError, refused } from './errors.js';
import {
  createLockFile,
  ensureDirectory,
  publishFile,
  type PublishIo,
  readRegularFile,
  syncDirectory,
} from './files.js';
import { type JsonObject, MAX_SNAPSHOT_BYTES } from './json.js';
import { type LockStrategy, withFileLock } from './lock.js';
import {
  parseWorkSnapshot,
  serializeWorkSnapshot,
  WORK_ID,
  type WorkSnapshot,
  type WorkState,
} from './schema.js';
import type { WorkDetail } from './steps.js';

// Observable Work Spec v1 §3.2: every mutation is one read, check and publish under owner.lock.

export const SNAPSHOT_FILE = 'work.json';
export const OWNER_LOCK_FILE = 'owner.lock';

export interface WorkStoreOptions {
  /** The collection root, already resolved (root.ts). */
  root: string;
  lockTimeoutMs?: number;
  lockStrategy?: LockStrategy;
  now?: () => number;
  io?: Partial<PublishIo>;
}

export interface WorkUnit {
  snapshot: WorkSnapshot;
  bytes: Buffer;
}

export type WorkCollectionEntry =
  | ({ id: string } & WorkUnit)
  | { id: string; error: ObservableWorkError };

export const newWorkId = (): string => randomBytes(16).toString('hex');
const clock = (options: WorkStoreOptions) => (options.now ?? Date.now)();

export function unitDirectory(root: string, id: string): string {
  if (!WORK_ID.test(id))
    throw invalid(`${JSON.stringify(id)} is not a unit id (32 lowercase hex characters)`);
  return path.join(root, id);
}

/** A unit as published, or null when it does not exist or its creation never finished. */
export function findWorkUnit(root: string, id: string): WorkUnit | null {
  const bytes = readRegularFile(unitDirectory(root, id), SNAPSHOT_FILE, MAX_SNAPSHOT_BYTES);
  if (!bytes) return null;
  const snapshot = parseWorkSnapshot(bytes);
  if (snapshot.id !== id) throw invalid(`The snapshot in ${id} names another unit`, { id });
  return { snapshot, bytes };
}

export function readWorkUnit(root: string, id: string): WorkUnit {
  const unit = findWorkUnit(root, id);
  if (!unit) throw invalid(`No unit ${id} in ${root}`, { id });
  return unit;
}

/** Every published unit of a root. An unreadable one is reported beside the others. */
export function readWorkCollection(root: string): WorkCollectionEntry[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw ioFailure(`Cannot list ${root}`, error);
  }
  return names
    .filter((name) => WORK_ID.test(name))
    .sort()
    .flatMap((id): WorkCollectionEntry[] => {
      try {
        const unit = findWorkUnit(root, id);
        return unit ? [{ id, ...unit }] : [];
      } catch (error) {
        if (error instanceof ObservableWorkError) return [{ id, error }];
        throw error;
      }
    });
}

function locked<T>(directory: string, options: WorkStoreOptions, action: () => T): T {
  return withFileLock(path.join(directory, OWNER_LOCK_FILE), action, {
    timeoutMs: options.lockTimeoutMs,
    strategy: options.lockStrategy,
  });
}

function publish(directory: string, snapshot: WorkSnapshot, options: WorkStoreOptions) {
  try {
    publishFile(directory, SNAPSHOT_FILE, serializeWorkSnapshot(snapshot), options.io);
  } catch (error) {
    // A caller with an unknown commit needs the id to read what was published.
    if (error instanceof ObservableWorkError) error.details.id = snapshot.id;
    throw error;
  }
  return snapshot;
}

/** Reserve `R/<id>` and publish revision 1. An existing directory is never adopted. */
export function createWorkUnit(
  input: JsonObject,
  options: WorkStoreOptions,
  id = newWorkId(),
): WorkSnapshot {
  const directory = unitDirectory(options.root, id);
  const snapshot = createSnapshot(input, id, clock(options));
  serializeWorkSnapshot(snapshot);
  try {
    ensureDirectory(options.root);
    mkdirSync(directory, { mode: 0o700 });
    syncDirectory(options.root);
    createLockFile(path.join(directory, OWNER_LOCK_FILE));
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') throw refused(`${directory} already exists`, { id });
    throw ioFailure(`Cannot create ${directory}`, error);
  }
  return locked(directory, options, () => publish(directory, snapshot, options));
}

/**
 * The single serialization point. `change` sees the published snapshot under the lock and returns
 * its successor, or null to publish nothing.
 */
export function mutateWorkUnit(
  id: string,
  options: WorkStoreOptions,
  change: (current: WorkSnapshot, at: number) => WorkSnapshot | null,
): { snapshot: WorkSnapshot; changed: boolean } {
  const directory = unitDirectory(options.root, id);
  return locked(directory, options, () => {
    const current = readWorkUnit(options.root, id).snapshot;
    const next = change(current, clock(options));
    if (!next) return { snapshot: current, changed: false };
    return { snapshot: publish(directory, next, options), changed: true };
  });
}

function mutateAt(
  id: string,
  expectedSeq: number,
  options: WorkStoreOptions,
  change: (current: WorkSnapshot, at: number) => WorkSnapshot,
): WorkSnapshot {
  return mutateWorkUnit(id, options, (current, at) => {
    if (current.seq !== expectedSeq)
      throw refused(`seq is ${current.seq}, not ${expectedSeq}; nothing was written`, {
        id,
        currentSeq: current.seq,
      });
    return change(current, at);
  }).snapshot;
}

export type WorkChanges = JsonObject | ((current: WorkSnapshot) => JsonObject);

/** The owner's edit, which also opens a question. */
export function putWorkUnit(
  id: string,
  expectedSeq: number,
  changes: WorkChanges,
  options: WorkStoreOptions,
): WorkSnapshot {
  return mutateAt(id, expectedSeq, options, (current, at) =>
    // The callback gets a copy: the rules below judge the snapshot as published.
    applyEdit(
      current,
      typeof changes === 'function' ? changes(structuredClone(current)) : changes,
      at,
    ),
  );
}

export function replyToWorkUnit(
  id: string,
  expectedSeq: number,
  key: string,
  options: WorkStoreOptions,
): WorkSnapshot {
  return mutateAt(id, expectedSeq, options, (current, at) => applyReply(current, key, at));
}

export function resolveWorkUnit(
  id: string,
  expectedSeq: number,
  resolution: WorkResolution,
  state: WorkState,
  options: WorkStoreOptions,
  detail: WorkDetail = {},
): WorkSnapshot {
  return mutateAt(id, expectedSeq, options, (current, at) =>
    applyResolve(current, resolution, state, at, detail),
  );
}
