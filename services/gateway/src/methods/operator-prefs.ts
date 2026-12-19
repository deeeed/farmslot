// Personal UI preferences, kept per exact principal generation (ADR-051).
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  isOperatorPrefs,
  isRecord,
  OPERATOR_PREF_KEYS,
  type OperatorPrefsRecord,
  type OperatorPrefsSetParams,
  type OperatorUiPreferences,
  type Principal,
  resolveOperatorPrefs,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';
import { principalOwnerKey } from '../security/work-originator.js';

type SavedPrefs = Partial<OperatorUiPreferences>;

interface Owner {
  principalId: string;
  principalGeneration: number;
}

function prefsPath({ principalId, principalGeneration }: Owner): string {
  const key = principalOwnerKey({ ownerId: principalId, ownerGeneration: principalGeneration });
  const name = createHash('sha256').update(key).digest('hex');
  return path.join(currentFarmPaths('gateway').config, 'operator-preferences', `${name}.json`);
}

function parseSaved(raw: string, owner: Owner): SavedPrefs | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    // The caller reports an unreadable file; it is never replaced with defaults.
    return undefined;
  }
  if (
    !isRecord(stored) ||
    stored.version !== 1 ||
    stored.principalId !== owner.principalId ||
    stored.principalGeneration !== owner.principalGeneration ||
    !isRecord(stored.preferences)
  )
    return undefined;
  // A value this gateway no longer accepts reads as never saved.
  const saved = Object.entries(stored.preferences).filter(([key, value]) =>
    isOperatorPrefs({ [key]: value }),
  );
  const preferences = Object.fromEntries(saved);
  return isOperatorPrefs(preferences) ? preferences : undefined;
}

async function readSaved(owner: Owner): Promise<SavedPrefs> {
  let raw: string;
  try {
    raw = await readFile(prefsPath(owner), 'utf8');
  } catch (error) {
    // Nothing saved yet: every preference has its default.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    throw error;
  }
  const saved = parseSaved(raw, owner);
  if (!saved)
    throw new GatewayMethodError('INVALID_STATE', 'The saved preferences file is unreadable', {
      userAction: `move ${prefsPath(owner)} aside, then choose your settings again`,
    });
  return saved;
}

function parseSetParams(params: unknown): OperatorPrefsSetParams {
  if (
    !isRecord(params) ||
    Object.keys(params).some((key) => key !== 'preferences' && key !== 'onlyIfUnset') ||
    !(params.onlyIfUnset === undefined || typeof params.onlyIfUnset === 'boolean') ||
    !isOperatorPrefs(params.preferences) ||
    Object.keys(params.preferences).length === 0
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `operator.prefs.set accepts only your own ${OPERATOR_PREF_KEYS.join(', ')} with a listed value`,
    );
  return { preferences: params.preferences, onlyIfUnset: params.onlyIfUnset };
}

function toRecord(owner: Owner, saved: SavedPrefs): OperatorPrefsRecord {
  return {
    ...owner,
    preferences: resolveOperatorPrefs(saved),
    configured: OPERATOR_PREF_KEYS.filter((key) => Object.hasOwn(saved, key)),
  };
}

function ownerOf(principal: Principal): Owner {
  return { principalId: principal.id, principalGeneration: principal.generation ?? 0 };
}

/** Reads and read-modify-writes run one at a time, so concurrent clients never lose an update. */
let tail: Promise<unknown> = Promise.resolve();

function inOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation, operation);
  tail = result;
  return result;
}

/** The caller is the only identity these methods can name, so any parameter is refused. */
export async function getOperatorPrefs(
  principal: Principal,
  params: unknown,
): Promise<OperatorPrefsRecord> {
  if (params !== undefined && !(isRecord(params) && Object.keys(params).length === 0))
    throw new GatewayMethodError('INVALID_PARAMS', 'operator.prefs.get takes no parameters');
  const owner = ownerOf(principal);
  return inOrder(async () => toRecord(owner, await readSaved(owner)));
}

/** Saves the caller's preferences and calls `publish` only when a saved value changed. */
export async function setOperatorPrefs(
  principal: Principal,
  params: unknown,
  publish: (record: OperatorPrefsRecord) => void,
): Promise<OperatorPrefsRecord> {
  const { preferences, onlyIfUnset } = parseSetParams(params);
  const owner = ownerOf(principal);
  return inOrder(async () => {
    const saved = await readSaved(owner);
    const next: SavedPrefs = onlyIfUnset
      ? { ...preferences, ...saved }
      : { ...saved, ...preferences };
    const record = toRecord(owner, next);
    if (OPERATOR_PREF_KEYS.every((key) => saved[key] === next[key])) return record;
    const file = prefsPath(owner);
    await mkdir(path.dirname(file), { recursive: true });
    await atomicWriteTextFile(
      file,
      `${JSON.stringify({ version: 1, ...owner, preferences: next }, null, 2)}\n`,
    );
    publish(record);
    return record;
  });
}
