// Personal UI preferences, kept per exact principal generation (ADR-051).
import {
  applyOperatorPrefs,
  applyPRTakeovers,
  isOperatorPrefs,
  isPRTakeoverChange,
  isRecord,
  MAX_ADOPTED_PRS,
  OPERATOR_PREF_KEYS,
  type OperatorPrefsRecord,
  type OperatorPrefsSetParams,
  type OperatorUiPreferences,
  type Principal,
  type PRTakeoverChange,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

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

const SET_FIELDS: ReadonlySet<string> = new Set(['preferences', 'onlyIfUnset', 'takeovers']);

function parseSetParams(params: unknown): OperatorPrefsSetParams & { preferences: SavedPrefs } {
  const refuse = () =>
    new GatewayMethodError(
      'INVALID_PARAMS',
      `operator.prefs.set accepts only your own ${OPERATOR_PREF_KEYS.join(', ')} with a listed value`,
    );
  if (!isRecord(params) || Object.keys(params).some((key) => !SET_FIELDS.has(key))) throw refuse();
  const { preferences = {}, onlyIfUnset, takeovers } = params;
  if (
    !(onlyIfUnset === undefined || typeof onlyIfUnset === 'boolean') ||
    !(takeovers === undefined || isPRTakeoverChange(takeovers)) ||
    !isOperatorPrefs(preferences) ||
    (Object.keys(preferences).length === 0 && !takeovers)
  )
    throw refuse();
  // A whole list would drop what another device took over since this one last read it.
  if (!onlyIfUnset && Object.hasOwn(preferences, 'pr.mine.adopted'))
    throw new GatewayMethodError('INVALID_PARAMS', 'Change pr.mine.adopted with takeovers');
  return { preferences, onlyIfUnset, takeovers };
}

/** The saved preferences with a takeover change. Nothing is dropped to make room. */
function withTakeovers(saved: SavedPrefs, change: PRTakeoverChange): SavedPrefs {
  const adopted = applyPRTakeovers(saved['pr.mine.adopted'] ?? [], change);
  if (adopted.length > MAX_ADOPTED_PRS)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `You can take over at most ${MAX_ADOPTED_PRS} PRs`,
      { userAction: 'release some PRs you took over, then try again' },
    );
  return { ...saved, 'pr.mine.adopted': adopted };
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
  const { preferences, onlyIfUnset, takeovers } = parseSetParams(params);
  const owner = recordOwnerOf(principal);
  return store.inOrder(async () => {
    const saved = await store.read(owner);
    const changed: SavedPrefs = onlyIfUnset
      ? { ...preferences, ...saved }
      : applyOperatorPrefs(saved, preferences);
    const next = takeovers ? withTakeovers(changed, takeovers) : changed;
    const record = toRecord(owner, next);
    if (OPERATOR_PREF_KEYS.every((key) => saved[key] === next[key])) return record;
    await store.write(owner, next);
    publish(record);
    return record;
  });
}
