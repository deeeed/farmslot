/** The Watching list as it is stored on the phone and as the synced pins it shows. */
import {
  OPERATOR_PINS,
  type OperatorPin,
  operatorPinKey,
  parseOperatorListEntries,
} from '@farmslot/protocol';

import { nativeWatchlistId, runWatchlistId, type WatchlistItem } from './watchlist-model';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeWatchlistItem(value: unknown): WatchlistItem | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const addedAt = nonEmptyString(value.addedAt) ?? new Date(0).toISOString();

  if (kind === 'run') {
    const runId = nonEmptyString(value.runId);
    const title = nonEmptyString(value.title);
    if (!runId || !title) return null;
    const slotId = nonEmptyString(value.slotId);
    const project = nonEmptyString(value.project);
    return {
      kind: 'run',
      id: runWatchlistId(runId),
      runId,
      ...(slotId ? { slotId } : {}),
      title,
      ...(project ? { project } : {}),
      addedAt,
    };
  }

  if (kind === 'slot') {
    const slotId = nonEmptyString(value.slotId);
    const title = nonEmptyString(value.title);
    return slotId && title ? { kind: 'slot', id: `slot:${slotId}`, slotId, title, addedAt } : null;
  }

  if (kind === 'native') {
    const sessionId = nonEmptyString(value.sessionId);
    const executionNodeId = nonEmptyString(value.executionNodeId);
    const title = nonEmptyString(value.title);
    if (!sessionId || !executionNodeId || !title) return null;
    const slotId = nonEmptyString(value.slotId);
    const runId = nonEmptyString(value.runId);
    return {
      kind: 'native',
      id: nativeWatchlistId(executionNodeId, sessionId),
      sessionId,
      executionNodeId,
      title,
      ...(slotId ? { slotId } : {}),
      ...(runId ? { runId } : {}),
      addedAt,
    };
  }

  return null;
}

function watchlistItemFromPin(
  pin: OperatorPin,
  known: ReadonlyMap<string, WatchlistItem>,
): WatchlistItem[] {
  const id = operatorPinKey(pin);
  const addedAt = pin.createdAt;
  const item = known.get(id);
  if (pin.kind === 'slot')
    return [{ kind: 'slot', id, slotId: pin.slotId, title: pin.label ?? pin.slotId, addedAt }];
  if (pin.kind === 'run') {
    const held = item?.kind === 'run' ? item : undefined;
    const title = pin.label ?? held?.title ?? pin.runId;
    return [{ ...held, kind: 'run', id, runId: pin.runId, title, addedAt }];
  }
  if (pin.kind === 'native') {
    const { nativeSessionId: sessionId, executionNodeId } = pin;
    const held = item?.kind === 'native' ? item : undefined;
    const title = pin.label ?? held?.title ?? sessionId;
    return [{ ...held, kind: 'native', id, sessionId, executionNodeId, title, addedAt }];
  }
  // Companion always offers Co-Pilot itself.
  return [];
}

/** The pins Companion shows. Slot, run and project details it already held for a pin are kept. */
export function watchlistItemsFromPins(
  pins: readonly OperatorPin[],
  held: readonly WatchlistItem[],
): WatchlistItem[] {
  const known = new Map(held.map((item) => [item.id, item]));
  return pins.flatMap((pin) => watchlistItemFromPin(pin, known));
}

function pinFromWatchlistItem(item: WatchlistItem): OperatorPin[] {
  const fields = { label: item.title, createdAt: item.addedAt };
  const pin =
    item.kind === 'native'
      ? { ...fields, nativeSessionId: item.sessionId, executionNodeId: item.executionNodeId }
      : { ...fields, ...(item.kind === 'run' ? { runId: item.runId } : { slotId: item.slotId }) };
  return parseOperatorListEntries(OPERATOR_PINS, [{ kind: item.kind, ...pin }]);
}

/** `pins` after Companion's own list became `items`; pins it does not show are kept. */
export function pinsFromWatchlistItems(
  pins: readonly OperatorPin[],
  items: readonly WatchlistItem[],
): OperatorPin[] {
  const shown = new Set(items.map((item) => item.id));
  const pinned = new Set(pins.map(operatorPinKey));
  const kept = pins.filter((pin) => pin.kind === 'copilot' || shown.has(operatorPinKey(pin)));
  const added = items.filter((item) => !pinned.has(item.id)).flatMap(pinFromWatchlistItem);
  // New pins lead, but never push Co-Pilot out of first place.
  const lead = kept[0]?.kind === 'copilot' ? 1 : 0;
  return [...kept.slice(0, lead), ...added, ...kept.slice(lead)];
}

export interface StoredWatchlist {
  items: WatchlistItem[];
  pins: OperatorPin[];
  /** The gateway list `pins` started from; absent before the first sync. */
  base?: OperatorPin[];
  corrupt: boolean;
}

const EMPTY_WATCHLIST: StoredWatchlist = { items: [], pins: [], corrupt: false };

function normalizeWatchlistItems(values: readonly unknown[]): WatchlistItem[] {
  const seen = new Set<string>();
  const items: WatchlistItem[] = [];
  for (const candidate of values) {
    const normalized = normalizeWatchlistItem(candidate);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    items.push(normalized);
  }
  return items;
}

/** Reads a synced copy (`pins`, `base`, `items`) or the older list of items. */
export function parseWatchlistStorage(raw: string | null): StoredWatchlist {
  if (!raw) return EMPTY_WATCHLIST;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...EMPTY_WATCHLIST, corrupt: true };
  }
  if (Array.isArray(parsed)) {
    const items = normalizeWatchlistItems(parsed);
    return { items, pins: pinsFromWatchlistItems([], items), corrupt: false };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.pins))
    return { ...EMPTY_WATCHLIST, corrupt: true };
  const pins = parseOperatorListEntries(OPERATOR_PINS, parsed.pins);
  const held = normalizeWatchlistItems(Array.isArray(parsed.items) ? parsed.items : []);
  return {
    items: watchlistItemsFromPins(pins, held),
    pins,
    ...(Array.isArray(parsed.base)
      ? { base: parseOperatorListEntries(OPERATOR_PINS, parsed.base) }
      : {}),
    corrupt: false,
  };
}
