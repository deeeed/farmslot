import type { QuickAskConfig } from '@farmslot/protocol';

export const QUICK_ASKS_CHANGED = 'farmslot-quick-asks-changed';

export interface QuickAsksChangedDetail {
  readonly config: QuickAskConfig;
  readonly storageError: string | null;
}
