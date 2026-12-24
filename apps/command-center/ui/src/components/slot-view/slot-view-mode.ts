import { viewChoiceField } from '@farmslot/protocol';

export type SlotMode = 'ide' | 'chat';

/** The layout an address asks for. Omitted, the reader sees the slot in their own. */
export const SLOT_MODE_VIEW = viewChoiceField<SlotMode | ''>('layout', '', ['ide', 'chat']);
