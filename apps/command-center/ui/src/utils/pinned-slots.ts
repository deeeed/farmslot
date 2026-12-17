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
export type WorkspacePinTarget =
  | { slotId: string }
  | { runId: string }
  | { nativeSessionId: string; executionNodeId: string; workspaceScope?: string };

/** Label stored on native pins created for the Co-Pilot session before it had a dedicated shortcut. */
export const COPILOT_PIN_LABEL = 'Co-Pilot';

export function defaultNativeSessionPinLabel(
  session: { id: string; runner: string; cwd?: string; name?: string },
  isCopilot = false,
): string {
  if (isCopilot) return COPILOT_PIN_LABEL;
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
 * True for a native pin that points at Co-Pilot: the live Co-Pilot target, or a legacy pin saved
 * with the Co-Pilot label whose session ID went stale after a rollover.
 */
export function isCopilotNativePin(
  pin: PinnedWorkspacePreference,
  copilotTarget?: { sessionId: string; executionNodeId?: string } | null,
): boolean {
  if (!('nativeSessionId' in pin)) return false;
  if (pin.label?.trim() === COPILOT_PIN_LABEL) return true;
  return Boolean(
    copilotTarget &&
    copilotTarget.sessionId === pin.nativeSessionId &&
    (copilotTarget.executionNodeId ?? 'local') === pin.executionNodeId,
  );
}

function sameTarget(pin: WorkspacePinTarget, target: WorkspacePinTarget): boolean {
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
    (!('workspaceScope' in entry) || typeof entry.workspaceScope === 'string') &&
    (!('label' in entry) || typeof entry.label === 'string')
  );
}

function readRaw(): PinnedWorkspacePreference[] {
  const raw = safeLsGet(KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is PinnedWorkspacePreference =>
        isPinnedSlotPreference(entry) ||
        isPinnedRunPreference(entry) ||
        isPinnedNativeSessionPreference(entry),
    );
  } catch {
    // Corrupt local navigation preferences are recoverable: reset them and fall back to no pins.
    safeLsSet(KEY, '[]');
    return [];
  }
}

function writeRaw(pins: PinnedWorkspacePreference[]): void {
  safeLsSet(KEY, JSON.stringify(pins));
  window.dispatchEvent(new CustomEvent(PINNED_SLOTS_CHANGED, { detail: { pins } }));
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
  return readRaw().filter((pin) => matchesPinWorkspaceScope(pin, workspaceScope));
}

export function isWorkspacePinned(target: WorkspacePinTarget): boolean {
  return readRaw().some((pin) => sameTarget(pin, target));
}

export function unpinWorkspace(target: WorkspacePinTarget): void {
  writeRaw(readRaw().filter((pin) => !sameTarget(pin, target)));
}

export function togglePinnedWorkspace(target: WorkspacePinTarget, label?: string): boolean {
  if (isWorkspacePinned(target)) {
    unpinWorkspace(target);
    return false;
  }
  const normalizedTarget: WorkspacePinTarget | null =
    'slotId' in target
      ? target.slotId.trim()
        ? { slotId: target.slotId.trim() }
        : null
      : 'runId' in target
        ? target.runId.trim()
          ? { runId: target.runId.trim() }
          : null
        : target.nativeSessionId.trim() && target.executionNodeId.trim()
          ? {
              nativeSessionId: target.nativeSessionId.trim(),
              executionNodeId: target.executionNodeId.trim(),
              ...(target.workspaceScope?.trim()
                ? { workspaceScope: target.workspaceScope.trim() }
                : {}),
            }
          : null;
  if (!normalizedTarget) return false;
  const cleanLabel = label?.trim() || undefined;
  const now = new Date().toISOString();
  writeRaw([
    ...readRaw(),
    {
      ...normalizedTarget,
      createdAt: now,
      updatedAt: now,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    },
  ]);
  return true;
}

export function isSlotPinned(slotId: string): boolean {
  return isWorkspacePinned({ slotId });
}

export function pinSlot(slotId: string): void {
  const trimmed = slotId.trim();
  if (!trimmed) return;
  const now = new Date().toISOString();
  const pins = readRaw();
  const existing = pins.find((pin) => sameTarget(pin, { slotId: trimmed }));
  if (existing) {
    existing.updatedAt = now;
    writeRaw(pins);
    return;
  }
  writeRaw([...pins, { slotId: trimmed, createdAt: now, updatedAt: now }]);
}

export function unpinSlot(slotId: string): void {
  const trimmed = slotId.trim();
  if (!trimmed) return;
  unpinWorkspace({ slotId: trimmed });
}

export function setPinnedSlotLabel(slotId: string, label: string | null): void {
  const trimmed = slotId.trim();
  if (!trimmed) return;
  const cleanLabel = label?.trim() || undefined;
  const now = new Date().toISOString();
  const pins = readRaw();
  const existing = pins.find((pin) => sameTarget(pin, { slotId: trimmed }));
  if (existing) {
    existing.updatedAt = now;
    if (cleanLabel) existing.label = cleanLabel;
    else delete existing.label;
    writeRaw(pins);
    return;
  }
  writeRaw([
    {
      slotId: trimmed,
      createdAt: now,
      updatedAt: now,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    },
    ...pins,
  ]);
}

export function togglePinnedSlot(slotId: string): boolean {
  if (isSlotPinned(slotId)) {
    unpinSlot(slotId);
    return false;
  }
  pinSlot(slotId);
  return true;
}
