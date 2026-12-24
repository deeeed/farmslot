import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  matchShortcut,
  type ShortcutBindings,
} from '../../utils/keyboard-shortcuts-registry.js';

export type SlotViewKeyboardAction =
  | { kind: 'none' }
  | { kind: 'toggle-sidebar' }
  | { kind: 'toggle-resource-panel' }
  | { kind: 'new-file' }
  | { kind: 'save-file' }
  | { kind: 'find-file' }
  | { kind: 'switch-relative-slot'; direction: -1 | 1 }
  | { kind: 'close-new-file-prompt' };

export interface SlotViewKeyboardDecisionInput {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  inTerminal: boolean;
  inEditable: boolean;
  hasSlotId: boolean;
  modalOpen: boolean;
  slotSwitcherCount: number;
  newFilePrompt: boolean;
}

const SLOT_ACTIONS = {
  'slot.fileSidebar': { kind: 'toggle-sidebar' },
  'slot.resourcePanel': { kind: 'toggle-resource-panel' },
  'slot.newFile': { kind: 'new-file' },
  'slot.save': { kind: 'save-file' },
  'find.file': { kind: 'find-file' },
} as const satisfies Record<string, SlotViewKeyboardAction>;
const SLOT_ACTION_IDS = Object.keys(SLOT_ACTIONS) as (keyof typeof SLOT_ACTIONS)[];

/**
 * The file sidebar is Cmd+Shift+B (Ctrl off a Mac), so Cmd+B stays the app sidebar's; the
 * resource panel Cmd+Shift+S, New File Cmd+N where the browser gives it to pages, Save Cmd+S and Quick Open Cmd+P. A terminal keeps all but Quick Open, on a Mac; the operator may rebind them.
 */
export function slotViewKeyboardAction(
  input: SlotViewKeyboardDecisionInput,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): SlotViewKeyboardAction {
  const focus = { editable: input.inEditable, terminal: input.inTerminal };
  const id = matchShortcut(input, SLOT_ACTION_IDS, bindings, focus, mac);
  if (id) return SLOT_ACTIONS[id];

  const slotSwitchDirection =
    input.code === 'BracketLeft' ? -1 : input.code === 'BracketRight' ? 1 : 0;
  if (
    input.altKey &&
    !input.metaKey &&
    !input.ctrlKey &&
    !input.shiftKey &&
    !input.inTerminal &&
    !input.inEditable &&
    input.hasSlotId &&
    !input.modalOpen &&
    input.slotSwitcherCount > 1 &&
    slotSwitchDirection !== 0
  ) {
    return { kind: 'switch-relative-slot', direction: slotSwitchDirection };
  }

  if (input.key === 'Escape' && input.newFilePrompt) {
    return { kind: 'close-new-file-prompt' };
  }

  return { kind: 'none' };
}
