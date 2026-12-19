import type { CopilotRuntimeSession } from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from './storage.js';

export const PINNED_SLOTS_CHANGED = 'farmslot-pinned-slots-changed';

const KEY = 'farmslot:pinned-slots:v1';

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

function isPinnedSlotPreference(entry: unknown): entry is PinnedSlotPreference {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'slotId' in entry &&
    typeof entry.slotId === 'string' &&
    entry.slotId.trim().length > 0 &&
    !('runId' in entry) &&
    !('nativeSessionId' in entry) &&
    !('executionNodeId' in entry) &&
    !('copilot' in entry) &&
    (!('label' in entry) || typeof entry.label === 'string')
  );
}

function isPinnedRunPreference(entry: unknown): entry is PinnedRunPreference {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'runId' in entry &&
    typeof entry.runId === 'string' &&
    entry.runId.trim().length > 0 &&
    !('slotId' in entry) &&
    !('nativeSessionId' in entry) &&
    !('executionNodeId' in entry) &&
    !('copilot' in entry) &&
    (!('label' in entry) || typeof entry.label === 'string')
  );
}

function isPinnedNativeSessionPreference(entry: unknown): entry is PinnedNativeSessionPreference {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'nativeSessionId' in entry &&
    typeof entry.nativeSessionId === 'string' &&
    entry.nativeSessionId.trim().length > 0 &&
    'executionNodeId' in entry &&
    typeof entry.executionNodeId === 'string' &&
    entry.executionNodeId.trim().length > 0 &&
    !('slotId' in entry) &&
    !('runId' in entry) &&
    !('copilot' in entry) &&
    (!('workspaceScope' in entry) || typeof entry.workspaceScope === 'string') &&
    (!('label' in entry) || typeof entry.label === 'string')
  );
}

export function readRaw(): StoredPin[] {
  const raw = safeLsGet(KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const copilot = parsed.find(isPinnedCopilotPreference);
    return parsed.filter(
      (entry): entry is StoredPin =>
        isPinnedSlotPreference(entry) ||
        isPinnedRunPreference(entry) ||
        isPinnedNativeSessionPreference(entry) ||
        entry === copilot,
    );
  } catch {
    // Corrupt local navigation preferences are recoverable: reset them and fall back to no pins.
    safeLsSet(KEY, '[]');
    return [];
  }
}

export function writeRaw(pins: StoredPin[]): void {
  safeLsSet(KEY, JSON.stringify(pins));
  window.dispatchEvent(new CustomEvent(PINNED_SLOTS_CHANGED, { detail: { pins } }));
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
