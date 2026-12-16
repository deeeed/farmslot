import { runnerColor } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

export interface RunnerModelBadgeInput {
  runner?: string | null;
  model?: string | null;
  effort?: string | null;
  /** Last known identity of an agent that is not running now. */
  idle?: boolean;
}

export interface RunnerModelBadgePresentation {
  color: string;
  runner: string;
  model: string;
  effort: string;
  title: string;
}

/**
 * Canonical runner/model badge presentation for every Command Center screen.
 * Colors come only from the shared `@farmslot/theme` runner palette.
 */
export function runnerModelBadgePresentation(
  input: RunnerModelBadgeInput,
): RunnerModelBadgePresentation | null {
  const runner = input.runner?.trim() ?? '';
  const model = input.model?.trim() ?? '';
  const effort = input.effort?.trim() ?? '';
  if (!runner && !model) return null;
  const title = [
    runner ? `runner=${runner}` : '',
    model ? `model=${model}` : '',
    effort ? `effort=${effort}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    color: runnerColor(runner) ?? colors.textSecondary,
    runner: runner || 'runner',
    model,
    effort,
    title: input.idle ? `${title} (last known, not running)` : title,
  };
}
