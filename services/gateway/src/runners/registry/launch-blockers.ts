import path from 'node:path';

import { normalizeRunner } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { shellQuote } from '../../core/tmux.js';
import {
  captureFullRunnerTmuxPane,
  runRunnerSlotCommand,
} from '../../host-services/runner-slot-ops.js';
import { normalizeInstructionText } from '../observability-prompt-digest.js';
import { lineHasAuthBlockerPhrase, readPaneStateFromCapture } from '../pane-state-script.js';

import type { RunnerLaunchBlocker } from './types.js';

type LaunchBlockerCommand = (
  command: string,
) => Promise<{ exitCode: number; stdout: string; stderr?: string | undefined }>;

export function grokPaneShowsColdStartSession(pane: string, runnerId?: string | null): boolean {
  if (normalizeRunner(runnerId) !== 'grok') return false;
  return readPaneStateFromCapture(pane, runnerId).launchBlocker === 'cold-start';
}

export function runnerPaneHasDeferredLaunchBlocker(
  pane: string,
  runnerId?: string | null,
  blocker: RunnerLaunchBlocker | null = detectRunnerLaunchBlocker(pane, runnerId),
): boolean {
  return blocker?.defer === true;
}

export function runnerPaneShowsWorkspaceTrustPrompt(
  pane: string,
  runnerId?: string | null,
): boolean {
  const runner = normalizeRunner(runnerId);
  const value = normalizeInstructionText(pane).toLowerCase();
  if (runner === 'cursor') {
    return (
      value.includes('[a] trust this workspace') &&
      value.includes('[q] quit') &&
      value.includes('use arrow keys to navigate')
    );
  }
  if (runner === 'claude') {
    return (
      value.includes('accessing workspace:') &&
      value.includes('is this a project you created or one you trust?') &&
      value.includes('no, exit') &&
      value.includes('yes, i trust this folder') &&
      value.includes('enter to confirm')
    );
  }
  return false;
}

function runnerPaneShowsGrokProjectDirectoryPrompt(
  pane: string,
  runnerId?: string | null,
): boolean {
  if (normalizeRunner(runnerId) !== 'grok') return false;
  const value = normalizeInstructionText(pane).toLowerCase();
  return (
    value.includes('run grok build in a project directory') &&
    value.includes('(current)') &&
    value.includes('enter:submit')
  );
}

export function runnerLaunchBlockerAutoActionKey(
  autoAction: RunnerLaunchBlocker['autoAction'],
  pane = '',
): string | null {
  if (autoAction === 'cursor-trust-workspace') return 'a';
  if (autoAction === 'claude-trust-workspace') return 'Down';
  if (autoAction === 'grok-select-current-project') return 'Enter';
  if (autoAction === 'codex-skip-update') return '2';
  if (autoAction === 'codex-refresh-hooks-and-trust') {
    for (const line of pane.split('\n')) {
      const match = normalizeInstructionText(line).match(/\b(\d+)\.\s*Trust all and continue\b/i);
      if (match) return match[1];
    }
  }
  return null;
}

/**
 * Authorize and deliver a trust-prompt confirmation from FRESH evidence only.
 * Captures the pane untruncated and sends the keystroke derived from that capture.
 */
export async function resolveLaunchBlockerWithFreshEvidence(opts: {
  runnerId: string | null | undefined;
  target: string;
  logPrefix: string;
  exec: LaunchBlockerCommand;
  sendKeys: LaunchBlockerCommand;
  refreshCodexHooks?: () => Promise<void>;
  logNoFreshEvidence?: boolean;
}): Promise<{ outcome: 'sent'; key: string } | { outcome: 'no-fresh-evidence' }> {
  const fresh = await opts.exec(`capture-pane -p -t ${shellQuote(opts.target)} 2>/dev/null`);
  const runner = normalizeRunner(opts.runnerId);
  const blocker = detectRunnerLaunchBlocker(fresh.stdout, runner);
  const key = runnerLaunchBlockerAutoActionKey(blocker?.autoAction ?? null, fresh.stdout);
  if (!key) {
    if (opts.logNoFreshEvidence !== false) {
      console.log(
        `[${opts.logPrefix}] the fresh capture of ${opts.target} shows no actionable launch blocker; not sending`,
      );
    }
    return { outcome: 'no-fresh-evidence' };
  }
  if (blocker?.autoAction === 'codex-refresh-hooks-and-trust') {
    if (!opts.refreshCodexHooks) {
      console.log(
        `[${opts.logPrefix}] fresh Codex hooks-review prompt found in ${opts.target}, but no trusted hook refresh is available; not sending`,
      );
      return { outcome: 'no-fresh-evidence' };
    }
    await opts.refreshCodexHooks();
  }
  const keySequence =
    blocker?.autoAction === 'codex-refresh-hooks-and-trust' ||
    blocker?.autoAction === 'codex-skip-update' ||
    blocker?.autoAction === 'claude-trust-workspace'
      ? `${shellQuote(key)} ${shellQuote('Enter')}`
      : shellQuote(key);
  const sent = await opts.sendKeys(keySequence);
  if (sent.exitCode !== 0) {
    throw new Error(
      `Failed to apply trust confirmation ${key} in ${opts.target}: ${
        sent.stderr || sent.stdout || `exit ${sent.exitCode}`
      }`,
    );
  }
  console.log(
    `[${opts.logPrefix}] confirmed ${blocker?.kind ?? 'trust'} prompt in ${opts.target} with ${key} from fresh pane evidence`,
  );
  return { outcome: 'sent', key };
}

/** Capture the runner's pane and classify the launch blocker on it, if any. */
export async function readRunnerLaunchBlocker(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runnerId?: string | null,
): Promise<{ pane: string; blocker: RunnerLaunchBlocker | null }> {
  const pane = await captureFullRunnerTmuxPane(vars, target);
  return { pane, blocker: detectRunnerLaunchBlocker(pane, runnerId) };
}

function blockerFromPaneState(
  kind: ReturnType<typeof readPaneStateFromCapture>['launchBlocker'],
  runner: string,
): RunnerLaunchBlocker | null {
  switch (kind) {
    case 'workspace-trust':
      return {
        kind: 'workspace-trust',
        summary: `${runner === 'claude' ? 'Claude' : 'Cursor'} is waiting for workspace trust confirmation before the chat input is available.`,
        autoAction: runner === 'claude' ? 'claude-trust-workspace' : 'cursor-trust-workspace',
      };
    case 'project-directory':
      return {
        kind: 'project-directory',
        summary:
          'Grok is waiting for project-directory selection before the chat input is available.',
        autoAction: 'grok-select-current-project',
      };
    case 'hooks-review':
      return {
        kind: 'hooks-review',
        summary: 'Codex is waiting for repository hook review before the chat input is available.',
        autoAction: 'codex-refresh-hooks-and-trust',
      };
    case 'update-available':
      return {
        kind: 'update-available',
        summary: 'Codex is waiting for an update choice before the chat input is available.',
        autoAction: 'codex-skip-update',
      };
    case 'mcp-init':
      return {
        kind: 'mcp-init',
        summary: 'Runner is still initializing MCP integrations before the composer accepts input.',
        autoAction: null,
        defer: true,
      };
    case 'cold-start':
      return {
        kind: 'cold-start',
        summary: 'Runner session is still warming up before the composer accepts input.',
        autoAction: null,
        defer: true,
      };
    case 'usage-limit':
      return {
        kind: 'usage-limit',
        summary: `${runner} hit a usage/rate limit — the composer will not accept prompts until the limit resets.`,
        autoAction: null,
      };
    case 'auth-required':
      return {
        kind: 'auth-required',
        summary: `${runner} requires login/authentication before Farmslot can deliver the task prompt.`,
        autoAction: null,
      };
    default:
      return null;
  }
}

function runnerLineShowsAuthBlocker(line: string): boolean {
  // Ignore optional MCP auth warnings so they cannot masquerade as runner-auth blockers.
  if (/\bmcp\b/.test(line)) return false;
  return lineHasAuthBlockerPhrase(line);
}

export function detectRunnerLaunchBlocker(
  pane: string,
  runnerId?: string | null,
): RunnerLaunchBlocker | null {
  const paneState = readPaneStateFromCapture(pane, runnerId);
  const runner = normalizeRunner(runnerId);
  const fromState = blockerFromPaneState(paneState.launchBlocker, runner);
  if (fromState) return fromState;

  // Fallback when pane-state.sh is unavailable in unit tests or minimal captures.
  if (runnerPaneShowsWorkspaceTrustPrompt(pane, runnerId)) {
    return blockerFromPaneState('workspace-trust', runner);
  }
  if (runnerPaneShowsGrokProjectDirectoryPrompt(pane, runnerId)) {
    return blockerFromPaneState('project-directory', runner);
  }
  const lines = pane
    .split('\n')
    .map((line) => normalizeInstructionText(line).toLowerCase())
    .filter(Boolean);
  if (lines.some((line) => runnerLineShowsAuthBlocker(line))) {
    return blockerFromPaneState('auth-required', runner);
  }

  return null;
}

export async function writeRunnerLaunchBlockerSnapshot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  relativePath: string,
  content: string,
): Promise<void> {
  const targetPath = path.posix.isAbsolute(relativePath)
    ? relativePath
    : `${vars.remoteRepo}/${relativePath}`;
  const payload = Buffer.from(content, 'utf-8').toString('base64');
  const script = [
    "python3 - <<'PY'",
    'from pathlib import Path',
    'import base64',
    `target = Path(${JSON.stringify(targetPath)})`,
    `target.parent.mkdir(parents=True, exist_ok=True)`,
    `target.write_bytes(base64.b64decode(${JSON.stringify(payload)}))`,
    'PY',
  ].join('\n');
  const result = await runRunnerSlotCommand(vars, script);
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to write runner blocker snapshot ${targetPath}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
}
