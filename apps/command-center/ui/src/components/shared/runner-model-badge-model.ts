import { reasoningEffortLabel, runEngineLabel } from '@farmslot/protocol';
import { runnerColor } from '@farmslot/theme';

import { colors } from '../../styles/theme-tokens.js';

export interface RunnerModelBadgeInput {
  runner?: string | null;
  model?: string | null;
  /**
   * Omit when the screen has no effort to show. A present but blank effort reads
   * `default`, and `off` stays `off` (protocol \`reasoningEffortLabel\`).
   */
  effort?: string | null;
  /** Last known identity of an agent that is not running now. */
  idle?: boolean;
  /** Omit redundant `default` effort in dense table cells while keeping it in `title`. */
  hideDefaultEffort?: boolean;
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
  const rawEffort = input.effort === undefined ? '' : reasoningEffortLabel(input.effort);
  const effort = input.hideDefaultEffort && rawEffort === 'default' ? '' : rawEffort;
  if (!runner && !model) return null;
  // Same tooltip wording as the protocol run label (`runner/model · effort`).
  const title =
    input.effort === undefined
      ? [runner, model].filter(Boolean).join('/')
      : (runEngineLabel({ runner: runner || null, model: model || null, effort: input.effort }) ??
        '');
  return {
    color: runnerColor(runner) ?? colors.textSecondary,
    runner: runner || 'runner',
    model,
    effort,
    title: input.idle ? `${title} (last known, not running)` : title,
  };
}
