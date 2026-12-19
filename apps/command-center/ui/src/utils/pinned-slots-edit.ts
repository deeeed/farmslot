/**
 * Pin edits used outside the shell's cold start (pin buttons, slot labels, sidebar reorder). They
 * share the reader in `pinned-slots.ts`, which the sidebar reads on first paint.
 */
import { personalStorageKey } from './personal-storage.js';
import {
  COPILOT_PIN_KEY,
  copilotSidebarPinIndex,
  isSlotPinned,
  isWorkspacePin,
  isWorkspacePinned,
  PINNED_SLOTS_CHANGED,
  PINNED_SLOTS_STORAGE_KEY,
  type PinnedCopilotPreference,
  type PinnedSlotPreference,
  pinnedWorkspaceKey,
  readPinsCopy,
  readRaw,
  readWithCopilot,
  sameTarget,
  type StoredPin,
  type WorkspacePinTarget,
} from './pinned-slots.js';
import { safeLsSet } from './storage.js';

/** False when the browser refused to store them; the pins and their `base` are kept together. */
export function writeRaw(pins: StoredPin[], base: unknown = readPinsCopy().base): boolean {
  const saved = safeLsSet(
    personalStorageKey(PINNED_SLOTS_STORAGE_KEY),
    JSON.stringify(base ? { pins, base } : pins),
  );
  window.dispatchEvent(new CustomEvent(PINNED_SLOTS_CHANGED, { detail: { pins } }));
  return saved;
}

/** Pins or unpins the Co-Pilot sidebar shortcut; a re-pin returns it to the top. */
export function setCopilotSidebarPinned(pinned: boolean): void {
  if ((copilotSidebarPinIndex() !== null) === pinned) return;
  const now = new Date().toISOString();
  const pins = readRaw();
  const createdAt = pins.find((pin) => 'copilot' in pin)?.createdAt ?? now;
  const entry: PinnedCopilotPreference = { copilot: true, pinned, createdAt, updatedAt: now };
  const rest = pins.filter(isWorkspacePin);
  writeRaw(pinned ? [entry, ...rest] : [...rest, entry]);
}

export function unpinWorkspace(target: WorkspacePinTarget): void {
  writeRaw(readRaw().filter((pin) => !sameTarget(pin, target)));
}

export function isCopilotSidebarPinned(): boolean {
  return copilotSidebarPinIndex() !== null;
}

/**
 * Reorders the sidebar's visible pins (`visibleKeys`). `move` receives those pins' keys in their
 * current stored order, so an order saved meanwhile by another tab is the base, and returns the new
 * order or null for no change. Each moved pin takes the stored position of the one it replaces, so
 * pins hidden by workspace scope or filters keep their positions.
 */
export function reorderPinnedWorkspaces(
  visibleKeys: readonly string[],
  move: (currentKeys: string[]) => string[] | null,
): void {
  const pins = visibleKeys.includes(COPILOT_PIN_KEY)
    ? readWithCopilot(new Date().toISOString())
    : readRaw();
  const visible = new Set(visibleKeys);
  const current = pins.filter((pin) => visible.has(pinnedWorkspaceKey(pin)));
  const byKey = new Map(current.map((pin) => [pinnedWorkspaceKey(pin), pin]));
  const orderedKeys = move([...byKey.keys()]);
  if (!orderedKeys) return;
  const moving = orderedKeys.flatMap((key) => byKey.get(key) ?? []);
  if (orderedKeys.length !== current.length || new Set(moving).size !== current.length) return;
  const movingSet = new Set<StoredPin>(moving);
  let next = 0;
  writeRaw(pins.map((pin) => (movingSet.has(pin) ? moving[next++] : pin)));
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
  const existing = pins.find(
    (pin): pin is PinnedSlotPreference => 'slotId' in pin && pin.slotId === trimmed,
  );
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
