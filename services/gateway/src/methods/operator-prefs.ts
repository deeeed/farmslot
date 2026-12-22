// Personal UI preferences, kept per exact principal generation (ADR-051).
import {
  applyOperatorPrefs,
  isOperatorPrefs,
  isRecord,
  OPERATOR_PREF_KEYS,
  type OperatorPrefsRecord,
  type OperatorPrefsSetParams,
  type OperatorUiPreferences,
  type Principal,
  renameLaunchNode,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';

import { OwnerRecordStore, type RecordOwner, recordOwnerOf } from './owner-record-store.js';

type SavedPrefs = Partial<OperatorUiPreferences>;

/** A value this gateway no longer accepts reads as never saved. */
function parseSaved(stored: Record<string, unknown>): SavedPrefs | undefined {
  if (!isRecord(stored.preferences)) return undefined;
  const saved = Object.entries(stored.preferences).filter(([key, value]) =>
    isOperatorPrefs({ [key]: value }),
  );
  const preferences = Object.fromEntries(saved);
  return isOperatorPrefs(preferences) ? preferences : undefined;
}

const store = new OwnerRecordStore<SavedPrefs>({
  directory: 'operator-preferences',
  label: 'preferences',
  parse: parseSaved,
  serialize: (preferences) => ({ preferences }),
  empty: {},
});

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

/** Chat calls this gateway's machine `local`, terminals use its name: launches keep the name. */
function nameLocalMachine(preferences: SavedPrefs): SavedPrefs {
  const launches = preferences['launch.memory'];
  const machine = launches && readMachinePoolSnapshot().localMachines[0];
  return machine
    ? { ...preferences, 'launch.memory': renameLaunchNode(launches, 'local', machine) }
    : preferences;
}

function toRecord(owner: RecordOwner, saved: SavedPrefs): OperatorPrefsRecord {
  return {
    ...owner,
    preferences: resolveOperatorPrefs(saved),
    configured: OPERATOR_PREF_KEYS.filter((key) => Object.hasOwn(saved, key)),
  };
}

/** The caller is the only identity these methods can name, so any parameter is refused. */
export async function getOperatorPrefs(
  principal: Principal,
  params: unknown,
): Promise<OperatorPrefsRecord> {
  if (params !== undefined && !(isRecord(params) && Object.keys(params).length === 0))
    throw new GatewayMethodError('INVALID_PARAMS', 'operator.prefs.get takes no parameters');
  const owner = recordOwnerOf(principal);
  return store.inOrder(async () => toRecord(owner, await store.read(owner)));
}

/** Saves the caller's preferences and calls `publish` only when a saved value changed. */
export async function setOperatorPrefs(
  principal: Principal,
  params: unknown,
  publish: (record: OperatorPrefsRecord) => void,
): Promise<OperatorPrefsRecord> {
  const { onlyIfUnset, ...accepted } = parseSetParams(params);
  const preferences = nameLocalMachine(accepted.preferences);
  const owner = recordOwnerOf(principal);
  return store.inOrder(async () => {
    const saved = await store.read(owner);
    const next: SavedPrefs = onlyIfUnset
      ? { ...preferences, ...saved }
      : applyOperatorPrefs(saved, preferences);
    const record = toRecord(owner, next);
    if (OPERATOR_PREF_KEYS.every((key) => saved[key] === next[key])) return record;
    await store.write(owner, next);
    publish(record);
    return record;
  });
}
