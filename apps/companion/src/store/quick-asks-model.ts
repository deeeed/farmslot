import {
  addCustomQuickAsk,
  type AddCustomQuickAskInput,
  defaultQuickAskConfig,
  deleteCustomQuickAsk,
  hasQuickAskCustomizations,
  OPERATOR_QUICK_ASKS,
  type OperatorQuickAsk,
  parseOperatorListEntries,
  type QuickAskConfig,
  resetQuickAskConfig,
  restoreBuiltInQuickAsk,
  sanitizeQuickAskConfig,
  toggleBuiltInQuickAskHidden,
  updateQuickAskPreset,
  type UpdateQuickAskPresetPatch,
} from '@farmslot/protocol';

export const QUICK_ASKS_STORAGE_KEY = 'farmslot:quick-asks:v1';

export type PendingQuickAskMutation =
  | { kind: 'add'; input: AddCustomQuickAskInput }
  | { kind: 'update'; id: string; patch: UpdateQuickAskPresetPatch }
  | { kind: 'toggleHidden'; id: string; hidden?: boolean }
  | { kind: 'restoreBuiltIn'; id: string }
  | { kind: 'delete'; id: string }
  | { kind: 'reset' };

export interface ParsedQuickAsksStorage {
  readonly config: QuickAskConfig;
  /** The gateway list `config` started from; absent before the first sync. */
  readonly base?: OperatorQuickAsk[];
  readonly corrupt: boolean;
}

export function parseQuickAsksStorage(raw: string | null): ParsedQuickAsksStorage {
  if (raw === null || raw.trim() === '') {
    return { config: defaultQuickAskConfig(), corrupt: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { config: defaultQuickAskConfig(), corrupt: true };
    }
    return {
      config: sanitizeQuickAskConfig(parsed),
      ...('base' in parsed && Array.isArray(parsed.base)
        ? { base: parseOperatorListEntries(OPERATOR_QUICK_ASKS, parsed.base) }
        : {}),
      corrupt: false,
    };
  } catch (error: unknown) {
    console.warn('[quick-asks] malformed stored config JSON:', error);
    return { config: defaultQuickAskConfig(), corrupt: true };
  }
}

export function applyPendingQuickAskMutation(
  config: QuickAskConfig,
  mutation: PendingQuickAskMutation,
): QuickAskConfig {
  switch (mutation.kind) {
    case 'add':
      return addCustomQuickAsk(config, mutation.input);
    case 'update':
      return updateQuickAskPreset(config, mutation.id, mutation.patch);
    case 'toggleHidden':
      return toggleBuiltInQuickAskHidden(config, mutation.id, mutation.hidden);
    case 'restoreBuiltIn':
      return restoreBuiltInQuickAsk(config, mutation.id);
    case 'delete':
      return deleteCustomQuickAsk(config, mutation.id);
    case 'reset':
      return resetQuickAskConfig();
  }
}

export function hasLocalQuickAskCustomizations(config: QuickAskConfig): boolean {
  return hasQuickAskCustomizations(config);
}
