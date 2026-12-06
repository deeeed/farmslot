import type { ResolvedQuickAsk } from '@farmslot/protocol';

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

export interface SplitDrawerShortcutEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export const NATIVE_SESSION_COMPACT_THRESHOLD_PERCENT = 75;

/**
 * Match Cmd+Shift+D (macOS) / Ctrl+Shift+D (Linux/Windows) for toggling the
 * split-view diff/artifacts drawer beside the live agent conversation.
 */
export function isSplitDrawerShortcutKey(event: SplitDrawerShortcutEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'd';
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
