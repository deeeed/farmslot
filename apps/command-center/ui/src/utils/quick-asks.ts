import {
  addCustomQuickAsk,
  type AddCustomQuickAskInput,
  defaultQuickAskConfig,
  deleteCustomQuickAsk,
  hasQuickAskCustomizations,
  type QuickAskConfig,
  type QuickAskContext,
  resetQuickAskConfig,
  type ResolvedQuickAsk,
  resolveQuickAsksForContext,
  type ResolveQuickAsksOptions,
  restoreBuiltInQuickAsk,
  sanitizeQuickAskConfig,
  toggleBuiltInQuickAskHidden,
  updateQuickAskPreset,
  type UpdateQuickAskPresetPatch,
} from '@farmslot/protocol';

import { safeLsGet, safeLsRemove, safeLsSet } from './storage.js';

export const QUICK_ASKS_STORAGE_KEY = 'farmslot.quickAsks.v1';
export const QUICK_ASKS_CHANGED = 'farmslot-quick-asks-changed';

export interface QuickAsksChangedDetail {
  readonly config: QuickAskConfig;
  readonly storageError: string | null;
}

let lastStorageError: string | null = null;
let storageBridgeBound = false;

function ensureStorageSyncBridge(): void {
  if (
    storageBridgeBound ||
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return;
  }
  storageBridgeBound = true;
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== null && event.key !== QUICK_ASKS_STORAGE_KEY) return;
    lastStorageError = null;
    dispatchQuickAsksChanged(readStoredConfig());
  });
}

function readStoredConfig(): QuickAskConfig {
  ensureStorageSyncBridge();
  const raw = safeLsGet(QUICK_ASKS_STORAGE_KEY);
  if (!raw) return defaultQuickAskConfig();
  try {
    return sanitizeQuickAskConfig(JSON.parse(raw));
  } catch (error) {
    console.warn('[quick-asks] ignoring malformed localStorage config:', error);
    return defaultQuickAskConfig();
  }
}

function dispatchQuickAsksChanged(config: QuickAskConfig): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(
    new CustomEvent<QuickAsksChangedDetail>(QUICK_ASKS_CHANGED, {
      detail: { config, storageError: lastStorageError },
    }),
  );
}

export function getQuickAsksStorageError(): string | null {
  return lastStorageError;
}

export function getQuickAskConfig(): QuickAskConfig {
  return readStoredConfig();
}

export function setQuickAskConfig(config: unknown): QuickAskConfig {
  ensureStorageSyncBridge();
  const sanitized = sanitizeQuickAskConfig(config);
  if (hasQuickAskCustomizations(sanitized)) {
    const saved = safeLsSet(QUICK_ASKS_STORAGE_KEY, JSON.stringify(sanitized));
    if (!saved) {
      lastStorageError =
        'Unable to save Quick Asks to browser storage (quota exceeded or storage blocked).';
      console.warn('[quick-asks] failed to persist config to localStorage');
      const persisted = readStoredConfig();
      dispatchQuickAsksChanged(persisted);
      return persisted;
    }
    lastStorageError = null;
  } else {
    safeLsRemove(QUICK_ASKS_STORAGE_KEY);
    lastStorageError = null;
  }
  dispatchQuickAsksChanged(sanitized);
  return sanitized;
}

export function getQuickAsksForContext(
  context: QuickAskContext,
  options?: ResolveQuickAsksOptions,
): ResolvedQuickAsk[] {
  return resolveQuickAsksForContext(context, readStoredConfig(), options);
}

export function addQuickAsk(input: AddCustomQuickAskInput): QuickAskConfig {
  return setQuickAskConfig(addCustomQuickAsk(readStoredConfig(), input));
}

export function updateQuickAsk(id: string, patch: UpdateQuickAskPresetPatch): QuickAskConfig {
  return setQuickAskConfig(updateQuickAskPreset(readStoredConfig(), id, patch));
}

export function toggleBuiltInQuickAsk(id: string, hidden?: boolean): QuickAskConfig {
  return setQuickAskConfig(toggleBuiltInQuickAskHidden(readStoredConfig(), id, hidden));
}

export function restoreBuiltInQuickAskOverride(id: string): QuickAskConfig {
  return setQuickAskConfig(restoreBuiltInQuickAsk(readStoredConfig(), id));
}

export function removeCustomQuickAsk(id: string): QuickAskConfig {
  return setQuickAskConfig(deleteCustomQuickAsk(readStoredConfig(), id));
}

export function resetQuickAsks(): QuickAskConfig {
  safeLsRemove(QUICK_ASKS_STORAGE_KEY);
  lastStorageError = null;
  const next = resetQuickAskConfig();
  dispatchQuickAsksChanged(next);
  return next;
}
