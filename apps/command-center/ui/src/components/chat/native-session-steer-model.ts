import type { ResolvedQuickAsk } from '@farmslot/protocol';

import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import {
  DEFAULT_SHORTCUT_BINDINGS,
  matchesShortcut,
  type ShortcutBindings,
} from '../../utils/keyboard-shortcuts-registry.js';

export type NativeSessionSteerChipTone = 'default' | 'accent' | 'warn';

export interface NativeSessionSteerChip {
  id: string;
  label: string;
  prompt: string;
  tone: NativeSessionSteerChipTone;
  ariaLabel: string;
  /** When true, clicking delivers the prompt immediately if the session is ready. */
  submit?: boolean;
  /** Distinguishes user-configured Quick Ask chips from built-in runtime steer actions. */
  quickAsk?: boolean;
}

export interface NativeSessionSteerInput {
  busy: boolean;
  hasDraft: boolean;
  contextFillPercent: number | null;
  disabled: boolean;
  voiceActive?: boolean;
  /** Resolved user-configured Quick Asks for the active session/copilot/run/slot context. */
  quickAsks?: readonly ResolvedQuickAsk[];
}

export interface SplitDrawerShortcutTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface SplitDrawerShortcutEvent {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: SplitDrawerShortcutTargetLike | EventTarget | null;
  composedPath?: () => EventTarget[];
}

export const NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT = 75;

const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .cm-editor, .monaco-editor, [role="textbox"], [role="searchbox"], [role="combobox"]';

function isEditableShortcutNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as SplitDrawerShortcutTargetLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  const contentEditable = el.getAttribute?.('contenteditable');
  if (
    contentEditable === '' ||
    contentEditable === 'true' ||
    contentEditable === 'plaintext-only'
  ) {
    return true;
  }
  const role = el.getAttribute?.('role');
  if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return true;
  return typeof el.closest === 'function' && Boolean(el.closest(EDITABLE_TARGET_SELECTOR));
}

/**
 * True when keyboard focus is inside an editable input, textarea, contenteditable region,
 * or code editor where Cmd+D means select-next-occurrence rather than toggling the drawer.
 */
export function isEditableShortcutTarget(
  event: Pick<SplitDrawerShortcutEvent, 'target' | 'composedPath'>,
): boolean {
  const candidates: unknown[] =
    typeof event.composedPath === 'function'
      ? event.composedPath()
      : event.target
        ? [event.target]
        : [];
  return candidates.some((candidate) => isEditableShortcutNode(candidate));
}

/** A bare `/` typed outside any editable field moves focus into the chat composer. */
export function isComposerFocusShortcutKey(
  event: SplitDrawerShortcutEvent & { ctrlKey?: boolean },
): boolean {
  if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return false;
  return !isEditableShortcutTarget(event);
}

/**
 * The Workspace-beside-chat chord itself: Cmd+Shift+D on a Mac and Ctrl+Shift+D elsewhere unless
 * rebound. Cmd and Ctrl chords run from text fields; an Option chord there types text instead.
 */
export function isWorkspaceBesideChord(
  event: SplitDrawerShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  const focus = { editable: isEditableShortcutTarget(event), terminal: false };
  return matchesShortcut(event, 'sessions.workspaceBeside', bindings, focus, mac);
}

/** The chord, or the desktop-safe Cmd+D alias of a Mac while focus is outside text fields. */
export function isSplitDrawerShortcutKey(
  event: SplitDrawerShortcutEvent,
  mac = APPLE_PLATFORM,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
): boolean {
  if (isWorkspaceBesideChord(event, mac, bindings)) return true;
  const focus = { editable: isEditableShortcutTarget(event), terminal: false };
  return matchesShortcut(event, 'sessions.workspaceBesideAlias', bindings, focus, mac);
}

/**
 * Derive compact contextual quick-steer & Quick-Ask chips rendered above the Command Center
 * native session composer. Hidden while the operator is typing, recording voice,
 * or when input is disabled.
 */
export function buildNativeSessionSteerChips(
  input: NativeSessionSteerInput,
): NativeSessionSteerChip[] {
  if (input.disabled || input.hasDraft || input.voiceActive) {
    return [];
  }

  const needsCompact =
    input.contextFillPercent !== null &&
    Number.isFinite(input.contextFillPercent) &&
    input.contextFillPercent >= NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT;

  const compactChip: NativeSessionSteerChip = {
    id: 'compact',
    label: 'Compact',
    prompt: '/compact ',
    tone: 'warn',
    ariaLabel: 'Prefill compact handoff prompt for high context usage',
  };

  if (input.busy) {
    const chips: NativeSessionSteerChip[] = [
      {
        id: 'status',
        label: 'Status?',
        prompt: 'Quick status check: what are you working on right now?',
        tone: 'default',
        ariaLabel: 'Prefill quick status check',
      },
      {
        id: 'steer',
        label: 'Steer…',
        prompt: 'Quick steer: ',
        tone: 'accent',
        ariaLabel: 'Prefill a quick steer instruction',
      },
    ];
    if (needsCompact) {
      chips.push(compactChip);
    }
    return chips;
  }

  const chips: NativeSessionSteerChip[] = [];
  if (needsCompact) {
    chips.push(compactChip);
  }

  if (input.quickAsks !== undefined) {
    for (const preset of input.quickAsks) {
      chips.push({
        id: preset.id,
        label: preset.label,
        prompt: preset.prompt,
        tone: 'default',
        ariaLabel: `Quick Ask: ${preset.label}`,
        submit: true,
        quickAsk: true,
      });
    }
    return chips;
  }

  chips.push(
    {
      id: 'summarize-diff',
      label: 'Summarize diff',
      prompt: 'Summarize the current diff and highlight any risks.',
      tone: 'default',
      ariaLabel: 'Prefill summarize diff prompt',
    },
    {
      id: 'run-checks',
      label: 'Run checks',
      prompt: 'Run the relevant typecheck, lint, and tests and report any failures.',
      tone: 'default',
      ariaLabel: 'Prefill run checks prompt',
    },
  );
  return chips;
}
