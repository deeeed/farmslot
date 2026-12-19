import type { CopilotRuntimeSession } from '@farmslot/protocol';

import { personalStorageKey, personalWorkspaceKey, readPersonalCopy } from './personal-storage.js';
import { safeLsSet } from './storage.js';

export const PINNED_SLOTS_CHANGED = 'farmslot-pinned-slots-changed';

export const PINNED_SLOTS_STORAGE_KEY = 'farmslot:pinned-slots:v1';

export interface PinnedSlotPreference {
  slotId: string;
  createdAt: string;
  updatedAt: string;
  label?: string;
}

export interface PinnedRunPreference {
  runId: string;
  createdAt: string;
  updatedAt: string;
  label?: string;
}

export interface PinnedNativeSessionPreference {
  nativeSessionId: string;
  executionNodeId: string;
  workspaceScope?: string;
  createdAt: string;
  updatedAt: string;
  label?: string;
}

export type PinnedWorkspacePreference =
  | PinnedSlotPreference
  | PinnedRunPreference
  | PinnedNativeSessionPreference;
/**
 * Sidebar placement of the Co-Pilot shortcut. Stored beside workspace pins so its position is part
 * of the one pin order; no entry means pinned first, the default for existing users.
 */
export interface PinnedCopilotPreference {
  copilot: true;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export type StoredPin = PinnedWorkspacePreference | PinnedCopilotPreference;

/** Stable sidebar key for the Co-Pilot shortcut in a pin order. */
export const COPILOT_PIN_KEY = 'copilot';

export type WorkspacePinTarget =
  | { slotId: string }
  | { runId: string }
  | { nativeSessionId: string; executionNodeId: string; workspaceScope?: string };

export function defaultNativeSessionPinLabel(
  session: { id: string; runner: string; cwd?: string; name?: string },
  isCopilot = false,
  copilotLabel = 'Co-Pilot',
): string {
  if (isCopilot) return copilotLabel;
  const alias = session.name?.trim();
  if (alias) return alias;
  const folder = session.cwd?.split('/').filter(Boolean).at(-1) || session.id.slice(0, 8);
  return `${session.runner} · ${folder}`;
}

export function matchesPinWorkspaceScope(
  pin: PinnedWorkspacePreference,
  workspaceScope?: string | null,
): boolean {
  if (!('nativeSessionId' in pin)) return true;
  if (workspaceScope === undefined) return true;
  const activeScope = workspaceScope?.trim() ?? '';
  const pinScope = pin.workspaceScope?.trim() ?? '';
  return pinScope === activeScope;
}

/**
 * True for a native pin of the Co-Pilot runtime's session, or of the session its most recent
 * rollover replaced. Matches structured identity only; a chat merely named Co-Pilot never matches.
 */
export function isCopilotNativePin(
  pin: PinnedWorkspacePreference,
  copilot: Pick<CopilotRuntimeSession, 'nativeSession' | 'previousSessionId'> | null,
): boolean {
  const target = copilot?.nativeSession;
  return (
    !!target &&
    'nativeSessionId' in pin &&
    pin.executionNodeId === (target.executionNodeId ?? 'local') &&
    (pin.nativeSessionId === target.sessionId || pin.nativeSessionId === copilot.previousSessionId)
  );
}

function isPinnedCopilotPreference(entry: unknown): entry is PinnedCopilotPreference {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'copilot' in entry &&
    entry.copilot === true &&
    'pinned' in entry &&
    typeof entry.pinned === 'boolean' &&
    !('slotId' in entry) &&
    !('runId' in entry) &&
    !('nativeSessionId' in entry)
  );
}

export function isWorkspacePin(pin: StoredPin): pin is PinnedWorkspacePreference {
  return !('copilot' in pin);
}

/** Unique key of a stored pin, shared by the sidebar's render keys and its drag reorder. */
export function pinnedWorkspaceKey(pin: StoredPin): string {
  if ('copilot' in pin) return COPILOT_PIN_KEY;
  if ('runId' in pin) return `run:${pin.runId}`;
  if ('slotId' in pin) return `slot:${pin.slotId}`;
  return `native:${pin.executionNodeId}:${pin.nativeSessionId}:${pin.workspaceScope?.trim() ?? ''}`;
}

export function sameTarget(pin: StoredPin, target: WorkspacePinTarget): boolean {
  if ('slotId' in target) return 'slotId' in pin && pin.slotId === target.slotId;
  if ('runId' in target) return 'runId' in pin && pin.runId === target.runId;
  return (
    'nativeSessionId' in pin &&
    pin.nativeSessionId === target.nativeSessionId &&
    pin.executionNodeId === target.executionNodeId &&
    (pin.workspaceScope?.trim() ?? '') === (target.workspaceScope?.trim() ?? '')
  );
}

const PIN_TARGET_FIELDS = ['slotId', 'runId', 'nativeSessionId', 'executionNodeId', 'copilot'];

/** The stored entry targets exactly `fields`, each a non-empty id. */
function hasTarget(entry: unknown, ...fields: string[]): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const values = new Map(Object.entries(entry));
  return (
    PIN_TARGET_FIELDS.every((field) => {
      const value: unknown = values.get(field);
      return fields.includes(field)
        ? typeof value === 'string' && value.trim().length > 0
        : !values.has(field);
    }) &&
    ['label', 'workspaceScope'].every(
      (field) => !values.has(field) || typeof values.get(field) === 'string',
    )
  );
}

function isStoredWorkspacePin(entry: unknown): entry is PinnedWorkspacePreference {
  return (
    hasTarget(entry, 'slotId') ||
    hasTarget(entry, 'runId') ||
    hasTarget(entry, 'nativeSessionId', 'executionNodeId')
  );
}

/** This browser's pins, and the gateway list they started from once they were synced. */
export function readPinsCopy(): { pins: StoredPin[]; base?: unknown } {
  const { raw, shared, claimed } = readPersonalCopy(PINNED_SLOTS_STORAGE_KEY);
  if (!raw) return { pins: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    const stored = Array.isArray(parsed) ? { pins: parsed } : parsed;
    if (!stored || typeof stored !== 'object' || !('pins' in stored)) return { pins: [] };
    const entries: unknown[] = Array.isArray(stored.pins) ? stored.pins : [];
    const copilot = entries.find(isPinnedCopilotPreference);
    const scope = personalWorkspaceKey();
    const pins = entries.filter(
      (entry): entry is StoredPin => isStoredWorkspacePin(entry) || entry === copilot,
    );
    if (!scope) return { ...stored, pins };
    return {
      ...stored,
      // The shared copy may hold other identities' sessions; the identity's own copy never does,
      // but its scope text differs per browser and role.
      pins: shared
        ? pins.filter((pin) =>
            'nativeSessionId' in pin ? matchesPinWorkspaceScope(pin, scope) : claimed,
          )
        : pins.map((pin) => ('nativeSessionId' in pin ? { ...pin, workspaceScope: scope } : pin)),
    };
  } catch {
    // Corrupt local navigation preferences are recoverable: reset them and fall back to no pins.
    safeLsSet(personalStorageKey(PINNED_SLOTS_STORAGE_KEY), '[]');
    return { pins: [] };
  }
}

export function readRaw(): StoredPin[] {
  return readPinsCopy().pins;
}

function listWorkspacePins(): PinnedWorkspacePreference[] {
  return readRaw().filter(isWorkspacePin);
}

export function listPinnedSlots(): PinnedSlotPreference[] {
  return readRaw().filter((pin): pin is PinnedSlotPreference => 'slotId' in pin);
}

export function listPinnedNativeSessions(
  workspaceScope?: string | null,
): PinnedNativeSessionPreference[] {
  return readRaw().filter(
    (pin): pin is PinnedNativeSessionPreference =>
      'nativeSessionId' in pin && matchesPinWorkspaceScope(pin, workspaceScope),
  );
}

export function listPinnedWorkspaces(workspaceScope?: string | null): PinnedWorkspacePreference[] {
  return listWorkspacePins().filter((pin) => matchesPinWorkspaceScope(pin, workspaceScope));
}

function defaultCopilotPin(now: string): PinnedCopilotPreference {
  return { copilot: true, pinned: true, createdAt: now, updatedAt: now };
}

/** Stored pins with the default Co-Pilot placement (first) made explicit. */
export function readWithCopilot(now: string): StoredPin[] {
  const pins = readRaw();
  return pins.some((pin) => 'copilot' in pin) ? pins : [defaultCopilotPin(now), ...pins];
}

/**
 * Where the Co-Pilot shortcut sits among `listPinnedWorkspaces(workspaceScope)`: the count of those
 * pins stored before it, or null when the operator unpinned it from the sidebar.
 */
export function copilotSidebarPinIndex(workspaceScope?: string | null): number | null {
  const pins = readWithCopilot('');
  const index = pins.findIndex((pin) => 'copilot' in pin);
  const entry = pins[index];
  if (!('copilot' in entry) || !entry.pinned) return null;
  return pins
    .slice(0, index)
    .filter((pin) => isWorkspacePin(pin) && matchesPinWorkspaceScope(pin, workspaceScope)).length;
}

export function isWorkspacePinned(target: WorkspacePinTarget): boolean {
  return readRaw().some((pin) => sameTarget(pin, target));
}

export function isSlotPinned(slotId: string): boolean {
  return isWorkspacePinned({ slotId });
}
