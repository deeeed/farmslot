import type { SafetyTier } from '@farmslot/protocol';

import { quoteRunnerArgValue } from '../core/hooks.js';
import { shellQuote } from '../core/tmux.js';

import { assertSafeRunnerArgumentValue, runnerFlagsForTier } from './registry.js';

export function resolveAntigravityBinary(preferred?: string | null): string {
  const configured = preferred?.trim();
  if (configured) return configured;
  const envExecutable = process.env.FARMSLOT_AGY_EXECUTABLE?.trim();
  return envExecutable || 'agy';
}

function normalizedAntigravityEffort(effort?: string | null): string | undefined {
  const trimmed = effort?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined;
  assertSafeRunnerArgumentValue('effort', trimmed);
  return trimmed;
}

export function buildAntigravityArgvPrompt(prompt: string): string {
  return `--prompt-interactive ${shellQuote(prompt)}`;
}

export function buildAntigravityLaunch(options: {
  binary: string;
  model?: string | null;
  effort?: string | null;
  prompt?: string;
  repo: string;
  safetyTier?: SafetyTier;
  resumeSessionId?: string | null;
}): string {
  const flags = runnerFlagsForTier('antigravity', options.safetyTier);
  const parts = [quoteRunnerArgValue(options.binary), ...flags];
  if (options.model && options.model !== 'unknown') {
    assertSafeRunnerArgumentValue('model', options.model);
    parts.push('--model', quoteRunnerArgValue(options.model));
  }
  const effort = normalizedAntigravityEffort(options.effort);
  if (effort) parts.push('--effort', quoteRunnerArgValue(effort));
  if (options.resumeSessionId) {
    assertSafeRunnerArgumentValue('sessionId', options.resumeSessionId);
    parts.push('--resume', shellQuote(options.resumeSessionId));
  }
  if (options.prompt?.trim()) parts.push(buildAntigravityArgvPrompt(options.prompt));
  return `cd ${shellQuote(options.repo)} && ${parts.join(' ')}`;
}

export function buildAntigravityRefinementCommand(options: {
  binary: string;
  safetyFlags: string;
  modelFlag: string;
  effort?: string;
  resume: string;
  promptArg: string;
}): string {
  const effort = normalizedAntigravityEffort(options.effort);
  return [
    shellQuote(options.binary),
    options.safetyFlags,
    options.modelFlag.trim(),
    effort ? `--effort ${quoteRunnerArgValue(effort)}` : '',
    options.resume,
    `--prompt-interactive ${options.promptArg}`,
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildAntigravityDispatchCommand(options: {
  dispatchCmd?: string | null;
  antigravityPath?: string | null;
  expanded: string;
  model?: string | null;
  effort?: string | null;
  prompt: string;
  repo: string;
  safetyTier?: SafetyTier;
}): string {
  if (options.dispatchCmd?.includes('{antigravity_path}') && options.antigravityPath?.trim()) {
    return options.expanded;
  }
  return buildAntigravityLaunch({
    binary: resolveAntigravityBinary(options.antigravityPath),
    model: options.model,
    effort: options.effort,
    prompt: options.prompt,
    repo: options.repo,
    safetyTier: options.safetyTier,
  });
}
