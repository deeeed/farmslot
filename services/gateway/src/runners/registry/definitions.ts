import { DEFAULT_RUNNER, normalizeRunner, type ScriptedRunnerConfig } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { lazyImport } from '../../core/lazy-import.js';
import { claudeHookObservability } from '../claude-observability.js';
import { codexSessionObservability } from '../codex-observability.js';
import { createCursorLogObservability } from '../cursor-observability.js';
import { grokLogObservability } from '../grok-observability.js';
import type {
  ObservabilityReading,
  RunnerObservability,
  RunnerSessionDeliveryState,
  RunnerTaskProgressInput,
} from '../observability-types.js';
import { createPiHookObservability } from '../pi-observability.js';
import type { RunnerSessionUsageProvider } from '../session-usage-provider.js';

import {
  ANTIGRAVITY_RUNNER_DEFINITION,
  NONE_RUNNER_DEFINITION,
  OPENCODE_RUNNER_DEFINITION,
  PI_RUNNER_DEFINITION,
  SCRIPTED_INTERACTIVE_RUNNER,
  SCRIPTED_RUNNER_DEFINITION,
} from './definitions-additional.js';
import {
  CLAUDE_RUNNER_DEFINITION,
  CODEX_RUNNER_DEFINITION,
  CURSOR_RUNNER_DEFINITION,
  GROK_RUNNER_DEFINITION,
} from './definitions-primary.js';
import type { RunnerDefinition } from './types.js';

export const KNOWN_RUNNERS: Record<string, RunnerDefinition> = {
  claude: CLAUDE_RUNNER_DEFINITION,
  codex: CODEX_RUNNER_DEFINITION,
  cursor: CURSOR_RUNNER_DEFINITION,
  grok: GROK_RUNNER_DEFINITION,
  pi: PI_RUNNER_DEFINITION,
  opencode: OPENCODE_RUNNER_DEFINITION,
  none: NONE_RUNNER_DEFINITION,
  scripted: SCRIPTED_RUNNER_DEFINITION,
  antigravity: ANTIGRAVITY_RUNNER_DEFINITION,
};

// Kept lazy as before; the background-work module imports the registry back.
const loadClaudePendingQuestion = lazyImport(() => import('../claude-pending-question.js'));
const loadClaudeBackgroundWork = lazyImport(() => import('../claude-background-work.js'));

const KNOWN_RUNNER_OBSERVABILITY: Record<string, RunnerObservability> = {
  claude: {
    ...claudeHookObservability,
    supportsMidTurnPrompt: true,
    getPendingQuestion: async (vars, target) =>
      (await loadClaudePendingQuestion()).readClaudePendingQuestion(vars, target),
    getBackgroundWorkState: async (vars, target) =>
      (await loadClaudeBackgroundWork()).readClaudeBackgroundWorkState(vars, target),
  },
  codex: codexSessionObservability,
  cursor: createCursorLogObservability(),
  grok: grokLogObservability,
  pi: createPiHookObservability(),
  scripted: {
    getActivity: async (vars, target) =>
      (await import('../scripted-session.js')).scriptedActivity(vars, target),
    getTurnState: async (vars, target) =>
      (await import('../scripted-session.js')).scriptedTurn(vars, target),
    getContextPct: async () => null,
    activeTool: async () => null,
    lastTurnCompletedAt: async () => null,
    promptAccepted: async () => null,
    getSessionDeliveryState: async (vars, target) =>
      (await import('../scripted-session.js')).scriptedTurn(vars, target),
  },
};

export function isKnownRunner(runnerId?: string | null): boolean {
  if (!runnerId) return false;
  return Object.prototype.hasOwnProperty.call(KNOWN_RUNNERS, normalizeRunner(runnerId));
}

export function getRunnerDefinition(
  runnerId?: string | null,
  scripted?: ScriptedRunnerConfig,
): RunnerDefinition {
  const normalized = normalizeRunner(runnerId);
  if (
    normalized === 'scripted' &&
    scripted?.mode === 'scenario' &&
    scripted.scenario === 'late-ack'
  )
    return SCRIPTED_INTERACTIVE_RUNNER;
  const def = KNOWN_RUNNERS[normalized] ?? KNOWN_RUNNERS[DEFAULT_RUNNER];
  if (!def) throw new Error(`Unknown runner: ${runnerId}`);
  return def;
}

export function getRunnerObservability(runnerId?: string | null): RunnerObservability | null {
  if (!runnerId) return null;
  return KNOWN_RUNNER_OBSERVABILITY[normalizeRunner(runnerId)] ?? null;
}

export async function readRunnerTaskProgress(input: RunnerTaskProgressInput) {
  const runner = normalizeRunner(input.context?.runner ?? input.run.metrics.runner);
  return (await getRunnerDefinition(runner).taskProgress?.(input)) ?? null;
}

/** Bounded transcript accounting is a static runner capability. */
export function getRunnerSessionUsageProvider(
  runnerId?: string | null,
): RunnerSessionUsageProvider | null {
  if (!runnerId) return null;
  return KNOWN_RUNNERS[normalizeRunner(runnerId)]?.sessionUsageProvider ?? null;
}

export async function readRunnerTurnState(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
  expectedTurnToken?: string,
): Promise<ObservabilityReading<RunnerSessionDeliveryState> | null> {
  const observability = getRunnerObservability(runnerId);
  if (!observability?.getTurnState) return null;
  try {
    return await observability.getTurnState(vars, target, expectedTurnToken);
  } catch (error) {
    console.warn(
      `[runner-observability] turn-state read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return null;
  }
}

/** What {@link captureRunnerPromptAcceptanceBaseline} yields when the slot clock cannot be read. */
export function promptAcceptanceBaselineWithoutClock(
  runnerId: string,
  fallbackMs: number,
): number | null {
  return getRunnerObservability(runnerId)?.capturePromptAcceptanceBaseline ? null : fallbackMs;
}

export async function captureRunnerPromptAcceptanceBaseline(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId: string,
  fallbackMs = Date.now(),
): Promise<number | null> {
  const observability = getRunnerObservability(runnerId);
  if (!observability?.capturePromptAcceptanceBaseline) return fallbackMs;
  try {
    return await observability.capturePromptAcceptanceBaseline(vars, target);
  } catch (error) {
    // Native acceptance must use the provider's timebase. Falling back to the
    // gateway clock would reintroduce cross-node skew and false delivery proof.
    console.warn(
      `[runner-observability] prompt acceptance baseline failed for ${vars.slotId}: ${(error as Error).message}`,
    );
    return null;
  }
}
