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

import { personalStorageKey, readPersonalCopy } from './personal-storage.js';
import { QUICK_ASKS_CHANGED, type QuickAsksChangedDetail } from './quick-asks-events.js';
import { safeLsRemove, safeLsSet } from './storage.js';

export { QUICK_ASKS_CHANGED, type QuickAsksChangedDetail };
export const QUICK_ASKS_STORAGE_KEY = 'farmslot.quickAsks.v1';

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
    if (event.key !== null && !event.key.startsWith(QUICK_ASKS_STORAGE_KEY)) return;
    lastStorageError = null;
    dispatchQuickAsksChanged(readStoredConfig());
  });
}

/** This browser's Quick Asks, and the gateway list they started from once they were synced. */
export function readQuickAsksCopy(): { config: QuickAskConfig; base?: unknown } {
  ensureStorageSyncBridge();
  const { raw, claimed } = readPersonalCopy(QUICK_ASKS_STORAGE_KEY);
  if (!raw || !claimed) return { config: defaultQuickAskConfig() };
  try {
    const parsed: unknown = JSON.parse(raw);
    return {
      config: sanitizeQuickAskConfig(parsed),
      ...(parsed && typeof parsed === 'object' && 'base' in parsed ? { base: parsed.base } : {}),
    };
  } catch (error) {
    console.warn('[quick-asks] ignoring malformed localStorage config:', error);
    return { config: defaultQuickAskConfig() };
  }
}

function readStoredConfig(): QuickAskConfig {
  return readQuickAsksCopy().config;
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

export function setQuickAskConfig(
  config: unknown,
  base: unknown = readQuickAsksCopy().base,
): QuickAskConfig {
  const sanitized = sanitizeQuickAskConfig(config);
  const key = personalStorageKey(QUICK_ASKS_STORAGE_KEY);
  // An identity keeps even an empty copy, or the older browser-wide one would come back.
  if (key !== QUICK_ASKS_STORAGE_KEY || hasQuickAskCustomizations(sanitized)) {
    const saved = safeLsSet(key, JSON.stringify(base ? { ...sanitized, base } : sanitized));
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
  return setQuickAskConfig(resetQuickAskConfig());
}
