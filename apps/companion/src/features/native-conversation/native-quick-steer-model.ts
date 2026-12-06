import type { ResolvedQuickAsk } from '@farmslot/protocol';

export type QuickSteerChipTone = 'default' | 'accent' | 'warn';

export type QuickSteerChipAction =
  | { kind: 'prefill'; text: string; focus?: boolean }
  | { kind: 'send'; text: string }
  | { kind: 'stop' };

export interface QuickSteerChip {
  id: string;
  label: string;
  accessibilityLabel: string;
  tone: QuickSteerChipTone;
  action: QuickSteerChipAction;
  quickAsk?: boolean;
}

export interface QuickSteerInput {
  streaming: boolean;
  hasDraft: boolean;
  contextFillPercent: number | null;
  hasActiveRun: boolean;
  canStop: boolean;
  voiceActive: boolean;
  disabled: boolean;
  /** Resolved user-configured Quick Asks for the active conversation context. */
  quickAsks?: readonly ResolvedQuickAsk[];
}

export const QUICK_STEER_COMPACT_THRESHOLD_PERCENT = 75;
export const MAX_QUICK_STEER_CHIPS = 4;

/**
 * Derive contextual quick-steer & Quick-Ask chips for the active native conversation.
 * Returns an empty array whenever the composer is disabled, voice dictation is active,
 * or the user already has a draft so zero vertical space is wasted while typing or speaking.
 */
export function buildQuickSteerChips(input: QuickSteerInput): QuickSteerChip[] {
  if (input.disabled || input.voiceActive || input.hasDraft) {
    return [];
  }

  const needsCompact =
    input.contextFillPercent !== null &&
    Number.isFinite(input.contextFillPercent) &&
    input.contextFillPercent >= QUICK_STEER_COMPACT_THRESHOLD_PERCENT;

  const compactChip: QuickSteerChip = {
    id: 'compact',
    label: 'Compact / Handoff',
    accessibilityLabel: 'Prefill compact handoff prompt for high context usage',
    tone: 'warn',
    action: {
      kind: 'prefill',
      text: '/compact ',
      focus: true,
    },
  };

  const chips: QuickSteerChip[] = [];

  if (input.streaming) {
    chips.push({
      id: 'status',
      label: 'Status?',
      accessibilityLabel: 'Ask agent for a quick status check',
      tone: 'default',
      action: {
        kind: 'prefill',
        text: 'Quick status check: what are you working on right now?',
        focus: true,
      },
    });
    chips.push({
      id: 'steer',
      label: 'Steer…',
      accessibilityLabel: 'Prefill a quick steer instruction',
      tone: 'accent',
      action: {
        kind: 'prefill',
        text: 'Quick steer: ',
        focus: true,
      },
    });
    if (needsCompact) {
      chips.push(compactChip);
    }
    if (input.canStop) {
      chips.push({
        id: 'stop',
        label: 'Stop',
        accessibilityLabel: 'Stop current agent turn',
        tone: 'warn',
        action: { kind: 'stop' },
      });
    }
    return chips.slice(0, MAX_QUICK_STEER_CHIPS);
  }

  if (needsCompact) {
    chips.push(compactChip);
  }

  if (input.quickAsks !== undefined) {
    for (const preset of input.quickAsks) {
      chips.push({
        id: preset.id,
        label: preset.label,
        accessibilityLabel: `Quick Ask: ${preset.label}`,
        tone: 'default',
        quickAsk: true,
        action: {
          kind: 'send',
          text: preset.prompt,
        },
      });
    }
    return chips;
  }

  chips.push({
    id: 'summarize-diff',
    label: 'Summarize diff',
    accessibilityLabel: 'Ask agent to summarize the current diff',
    tone: 'default',
    action: {
      kind: 'prefill',
      text: 'Summarize the current diff and highlight any risks.',
      focus: true,
    },
  });

  chips.push({
    id: 'run-checks',
    label: 'Run checks',
    accessibilityLabel: 'Ask agent to run verification checks',
    tone: 'default',
    action: {
      kind: 'prefill',
      text: 'Run the relevant typecheck, lint, and tests and report any failures.',
      focus: true,
    },
  });

  chips.push({
    id: 'next-step',
    label: 'Next step?',
    accessibilityLabel: 'Ask agent for the recommended next step',
    tone: 'default',
    action: {
      kind: 'prefill',
      text: input.hasActiveRun
        ? 'What is the next step for this active run?'
        : 'What is the recommended next step from here?',
      focus: true,
    },
  });

  return chips.slice(0, MAX_QUICK_STEER_CHIPS);
}
