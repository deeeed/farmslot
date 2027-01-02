import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  DEFAULT_CURSOR_MODEL,
  DEFAULT_GROK_MODEL,
  DEFAULT_PI_MODEL,
  RUNNER_MOBILE_KEY_PROFILES,
  type RunnerMobileKeyProfile,
  runnerMobileKeyProfile,
} from '@farmslot/protocol';

import {
  buildCodexExecLaunch,
  buildInteractiveRefinementRunnerCommand,
  buildLaunchCommand,
  type BuildLaunchOptions,
  buildRunnerSessionReloadCommand,
  CLAUDE_WORKER_ENV_UNSET,
  withTaskRecipeTrustEnvironment,
} from './launch-command.js';
import { readPaneStateFromCapture } from './pane-state-script.js';
import { resolveWorkerDispatchPrompt } from './worker-prompt.js';

const CLEAR_RECIPE_TRUST_ENV =
  'unset FARMSLOT_RECIPE_SOURCE_TRUST FARMSLOT_RECIPE_SOURCE_KIND FARMSLOT_RECIPE_SOURCE_NAME FARMSLOT_RECIPE_SOURCE_DIGEST FARMSLOT_RECIPE_APPROVE_PLAN; ';

async function dispatchPrompt(taskFile: string): Promise<string> {
  return resolveWorkerDispatchPrompt('farmslot-farm', { taskFile });
}

describe('recipe source trust environment', () => {
  it('marks task-scoped PR recipe input untrusted before launching any runner', () => {
    const command = withTaskRecipeTrustEnvironment(
      'cd /repo && claude',
      '/repo',
      '.task/review/pr-1',
    );
    assert.match(command, /inputs\/inherited\/recipe-source\.json/);
    assert.match(command, /FARMSLOT_RECIPE_SOURCE_TRUST=untrusted/);
    assert.match(command, /FARMSLOT_RECIPE_SOURCE_KIND=task/);
    assert.match(command, /FARMSLOT_RECIPE_SOURCE_NAME=task-inherited/);
    assert.match(command, /else unset FARMSLOT_RECIPE_SOURCE_TRUST/);
    assert.match(command, /; cd \/repo && claude$/);
  });

  it('clears stale recipe provenance without a task directory', () => {
    const command = withTaskRecipeTrustEnvironment('claude', '/repo');
    assert.match(command, /^unset FARMSLOT_RECIPE_SOURCE_TRUST /);
    assert.match(command, /FARMSLOT_RECIPE_APPROVE_PLAN; claude$/);
  });
});
import {
  assertSupportedRunnerSpelling,
  detectRunnerLaunchBlocker,
  getRunnerDefinition,
  getRunnerObservability,
  grokPaneShowsColdStartSession,
  isRunnerPaneRetired,
  KNOWN_RUNNERS,
  normalizeRunner,
  resolveLaunchBlockerWithFreshEvidence,
  resolveSafeSendTimeoutMs,
  RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS,
  RUNNER_PANE_SAFE_SEND_TIMEOUT_MS,
  runnerAppliesOwnSandbox,
  runnerContinueCommand,
  runnerDefaultModel,
  runnerIdsMatchingPaneCommand,
  runnerIdsRequiringExplicitTerminationIdentity,
  runnerIdsSafeForUnattributedTermination,
  runnerLaunchBlockerAutoActionKey,
  runnerLineLooksWaiting,
  runnerNeedsPostLaunchPrompt,
  runnerPaneComposerDraftState,
  runnerPaneHasBufferedInstruction,
  runnerPaneHasPendingInstruction,
  runnerPaneHasProgressAfterInstruction,
  runnerPaneHasQueuedInstruction,
  runnerPaneLooksIdle,
  runnerPaneShouldSubmitExistingInstruction,
  runnerPaneShowsCurrentInteractiveProgress,
  runnerPaneShowsPreSendDuplicateInstruction,
  runnerPaneShowsPromptAccepted,
  runnerPaneShowsSubmittedInstruction,
  runnerPaneShowsTaskAlreadyRunning,
  runnerPaneShowsWorkspaceTrustPrompt,
  runnerPersistsSessionFiles,
  runnerProcessPattern,
  runnerProcessPatternSource,
  runnerPromptSubmitKey,
  runnerResolvesPreTaskLaunchBlockers,
  runnerSessionArchiveKind,
  runnerSessionPortability,
  runnerSessionReloadCapability,
  runnerSignalShowsCompletion,
  runnerSupportsEffort,
  runnerSupportsInteractivePrompt,
  runnerSupportsModel,
  runnerSupportsTmuxNudges,
} from './registry.js';
import { assertCodexWorkerDoesNotInjectMcpOverrides, makeVars } from './test-fixtures.js';

describe('scripted runner', () => {
  it('has exec launch mode', () => {
    assert.equal(getRunnerDefinition('scripted').defaultLaunchMode, 'exec');
    assert.equal(getRunnerDefinition('scripted').roleWindowStartupSettleMs, 0);
    assert.equal(getRunnerDefinition('codex').roleWindowStartupSettleMs, undefined);
  });

  it('enables structured prompt delivery only for the interactive scenario', () => {
    assert.equal(runnerSupportsInteractivePrompt('scripted'), false);
    assert.equal(
      runnerSupportsInteractivePrompt('scripted', { mode: 'command', commandRef: 'work' }),
      false,
    );
    assert.equal(
      runnerSupportsInteractivePrompt('scripted', { mode: 'scenario', scenario: 'success' }),
      false,
    );
    assert.equal(
      runnerSupportsInteractivePrompt('scripted', { mode: 'scenario', scenario: 'late-ack' }),
      true,
    );
    assert.equal(getRunnerDefinition('scripted').feedbackTiming, undefined);
    assert.equal(
      getRunnerDefinition('scripted', { mode: 'command', commandRef: 'work' }).feedbackTiming,
      undefined,
    );
    assert.equal(
      getRunnerDefinition('scripted', { mode: 'scenario', scenario: 'late-ack' }).feedbackTiming
        ?.pollMs,
      10,
    );
  });

  it('does not support tmux nudges', () => {
    assert.equal(runnerSupportsTmuxNudges('scripted'), false);
  });

  it('does not need post-launch prompt', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('scripted'), false);
  });

  it('does not resolve pre-task launch blockers', () => {
    assert.equal(runnerResolvesPreTaskLaunchBlockers('scripted'), false);
  });

  it('has null continue command', () => {
    assert.equal(runnerContinueCommand('scripted'), null);
  });

  it('matches scripted-runner process patterns', () => {
    const pattern = runnerProcessPattern('scripted');
    assert.ok(pattern.test('farmslot scripted-runner'));
    assert.ok(pattern.test('scripted-runner'));
  });

  it('rejects legacy fake runner ids instead of publishing them as aliases', () => {
    assert.equal(normalizeRunner('fake'), 'fake');
    assert.throws(() => assertSupportedRunnerSpelling('fake'), /use runner 'scripted'/);
  });
});

describe('claude runner', () => {
  it('normalizes legacy claude-code runner ids to claude', () => {
    assert.equal(normalizeRunner('claude-code'), 'claude');
    assert.equal(runnerNeedsPostLaunchPrompt('claude-code'), true);
  });

  it('needs post-launch prompt for normal interactive launches', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('claude'), true);
  });

  it('continues the live task with natural language instead of a session command', () => {
    assert.equal(
      runnerContinueCommand('claude'),
      'Continue the current task from where you left off.',
    );
  });

  it('accepts fable without making it the default model', () => {
    assert.equal(runnerSupportsModel('claude', 'fable'), true);
    assert.notEqual(getRunnerDefinition('claude').defaultModel, 'fable');
    assert.equal(runnerSupportsModel('codex', 'fable'), false);
  });
});

describe('codex runner', () => {
  it('advertises GPT-6 Sol with its supported reasoning efforts', () => {
    const definition = getRunnerDefinition('codex');
    assert.equal(definition.nativeChoices?.models.includes('gpt-6-sol'), true);
    assert.equal(definition.acceptsEffort?.('gpt-6-sol', 'ultra'), true);
  });

  it('is an interactive TUI runner that receives its task after launch', () => {
    assert.equal(getRunnerDefinition('codex').defaultLaunchMode, 'interactive');
    assert.equal(runnerNeedsPostLaunchPrompt('codex'), true);
    assert.equal(runnerSupportsInteractivePrompt('codex'), true);
    assert.equal(runnerSupportsTmuxNudges('codex'), true);
  });

  it('uses natural language for Codex in-TUI continue nudges', () => {
    assert.equal(
      runnerContinueCommand('codex'),
      'Continue the current task from where you left off.',
    );
  });

  it('launches interactive Codex with dangerous bypass enabled when the dangerous tier is passed', () => {
    const launch = buildCodexExecLaunch({
      binary: 'codex',
      model: 'gpt-5.5',
      prompt: 'Read TASK.md',
      repo: '/workspace/repo',
      safetyTier: 'dangerous',
    });
    // Use the isolated codex-home only if provisioned; otherwise fall back to global.
    assert.match(
      launch,
      /if \{ \[ -e '\/workspace\/\.farmslot-runtime\/repo\/\.agent\/codex-home\/auth\.json' \] \|\| \[ -e '\/workspace\/\.farmslot-runtime\/repo\/\.agent\/codex-home\/\.farmslot-provider-auth' \]; \}; then export CODEX_HOME='\/workspace\/\.farmslot-runtime\/repo\/\.agent\/codex-home';.*else unset CODEX_HOME;.*fi/,
    );
    assert.match(
      launch,
      /codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" --dangerously-bypass-approvals-and-sandbox .*--model gpt-5\.5/,
    );
    assertCodexWorkerDoesNotInjectMcpOverrides(launch);
    assert.match(launch, /model_reasoning_effort="high"/);
    assert.doesNotMatch(launch, /codex exec /);
    assert.match(launch, /'Read TASK\.md'/);
  });

  it('can launch Codex TUI without an argv task prompt so the pane remains steerable', () => {
    const launch = buildCodexExecLaunch({
      binary: 'codex',
      model: 'gpt-5.5',
      repo: '/workspace/repo',
      safetyTier: 'dangerous',
    });
    assert.match(
      launch,
      /then export CODEX_HOME='\/workspace\/\.farmslot-runtime\/repo\/\.agent\/codex-home';.*else unset CODEX_HOME;.*fi/,
    );
    assert.match(
      launch,
      /codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" --dangerously-bypass-approvals-and-sandbox .*model_reasoning_effort="high".*--model gpt-5\.5$/,
    );
    assert.doesNotMatch(launch, /Read TASK\.md/);
  });
});

describe('none runner', () => {
  it('does not need post-launch prompt', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('none'), false);
  });

  it('has null continue command', () => {
    assert.equal(runnerContinueCommand('none'), null);
  });
});

describe('opencode runner', () => {
  it('has null continue command', () => {
    assert.equal(runnerContinueCommand('opencode'), null);
  });
});

describe('cursor runner', () => {
  it('is registered as an interactive runner with the shared Cursor default model', () => {
    const def = getRunnerDefinition('cursor');
    assert.equal(def.id, 'cursor');
    assert.equal(def.defaultLaunchMode, 'interactive');
    assert.equal(runnerDefaultModel('cursor'), DEFAULT_CURSOR_MODEL);
  });

  it('treats the normal Cursor Agent TUI as steerable through tmux', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('cursor'), false);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('cursor'), true);
    assert.equal(runnerSupportsInteractivePrompt('cursor'), true);
    assert.equal(runnerSupportsTmuxNudges('cursor'), true);
    assert.equal(runnerContinueCommand('cursor'), null);
    assert.equal(getRunnerDefinition('cursor').requiresBusyComposerPoll, false);
    assert.equal(runnerPersistsSessionFiles('cursor'), false);
  });

  it('recognizes Cursor TUI waiting lines as nudge opportunities', () => {
    assert.equal(runnerLineLooksWaiting('press enter to continue', 'cursor'), true);
    assert.equal(runnerLineLooksWaiting('→ Plan, search, build anything', 'cursor'), true);
    assert.equal(runnerLineLooksWaiting('press enter to continue', 'codex'), true);
    assert.equal(runnerLineLooksWaiting('›', 'codex'), true);
    assert.equal(runnerLineLooksWaiting('› Run /review on my current changes', 'codex'), true);
  });

  it('treats a later idle prompt as ending stale progress text', () => {
    assert.equal(
      runnerPaneShowsCurrentInteractiveProgress('• Explored\nReview finished\n›', 'codex'),
      false,
    );
    assert.equal(
      runnerPaneShowsCurrentInteractiveProgress('✻ Explored 2 files\nReview finished\n❯', 'claude'),
      false,
    );
    assert.equal(runnerPaneShowsCurrentInteractiveProgress('✻ Reading…', 'claude'), true);
  });

  it('scopes Claude Churning progress labels away from Codex panes', () => {
    assert.equal(runnerPaneShowsCurrentInteractiveProgress('✻ Churning… (4s)', 'claude'), true);
    assert.equal(runnerPaneShowsCurrentInteractiveProgress('Churning...\n›', 'codex'), false);
  });

  it('detects Cursor idle prompt above trailing blank input-box rows', () => {
    assert.equal(
      runnerPaneLooksIdle(
        [
          '  Cursor Agent',
          ' ▄▄▄▄▄▄▄▄▄▄▄▄▄',
          '  → Plan, search, build anything',
          ' ▀▀▀▀▀▀▀▀▀▀▀▀▀',
          '',
          '',
          '',
          '',
          '',
        ],
        'cursor',
      ),
      true,
    );
  });

  it('detects Cursor workspace trust prompts before post-launch prompt delivery', () => {
    const pane = `
  │                                                                          │
  │                                                                          │
  │  ▶ [a] Trust this workspace                                              │
  │    [q] Quit                                                              │
  │                                                                          │
  │  Use arrow keys to navigate, Enter to select, or press the key shown     │
  │                                                                          │
  ╰──────────────────────────────────────────────────────────────────────────╯
`;

    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'cursor'), true);
    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'claude'), false);
    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'grok'), false);
    assert.deepEqual(detectRunnerLaunchBlocker(pane, 'cursor'), {
      kind: 'workspace-trust',
      summary:
        'Cursor is waiting for workspace trust confirmation before the chat input is available.',
      autoAction: 'cursor-trust-workspace',
    });
  });

  it('detects Claude workspace trust prompts before post-launch prompt delivery', () => {
    const pane = `
 Accessing workspace:

 /Volumes/FD/dev/metamask/metamask-extension-1

 Quick safety check: Is this a project you created or one you trust?

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`;

    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'claude'), true);
    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'cursor'), false);
    assert.deepEqual(detectRunnerLaunchBlocker(pane, 'claude'), {
      kind: 'workspace-trust',
      summary:
        'Claude is waiting for workspace trust confirmation before the chat input is available.',
      autoAction: 'claude-trust-workspace',
    });
    assert.equal(runnerLaunchBlockerAutoActionKey('claude-trust-workspace'), 'Down');
  });

  it('does not keep sending trust input once Cursor is already trusting the workspace', () => {
    const pane = `
  │    [a] Trust this workspace                                              │
  │    [q] Quit                                                              │
  │                                                                          │
  │  ⏳ Trusting workspace...                                                │
  │                                                                          │
  ╰──────────────────────────────────────────────────────────────────────────╯
`;

    assert.equal(runnerPaneShowsWorkspaceTrustPrompt(pane, 'cursor'), false);
  });

  it('detects Grok project-directory selection prompts before prompt delivery', () => {
    const pane = `
  ┃
  ┃  Run Grok Build in a project directory?
  ┃
  ┃  1 (○) farmslot-grok-probe (current)                                     █
  ┃                                /private/tmp/farmslot-grok-probe          █
  ┃  2 (○) farmslot                ~/dev/farmslot  (9m ago)
  ┃
  ┃  ↑/↓ navigate · y copy                                    Enter:submit
  ┃
`;

    assert.deepEqual(detectRunnerLaunchBlocker(pane, 'grok'), {
      kind: 'project-directory',
      summary:
        'Grok is waiting for project-directory selection before the chat input is available.',
      autoAction: 'grok-select-current-project',
    });
    assert.equal(detectRunnerLaunchBlocker(pane, 'cursor'), null);
  });

  it('resolveLaunchBlockerWithFreshEvidence sends the detector key for the captured target', async () => {
    const grokPane = `
  ┃  Run Grok Build in a project directory?
  ┃  1 (○) farmslot-grok-probe (current)
  ┃  ↑/↓ navigate · y copy                                    Enter:submit
`;
    const commands: string[] = [];
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'grok',
      target: 'ff-2:agent.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'ff-2:agent.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        return { exitCode: 0, stdout: tmuxCommand.startsWith('capture-pane') ? grokPane : '' };
      },
    });
    assert.deepEqual(result, { outcome: 'sent', key: 'Enter' });
    assert.equal(commands.length, 2);
    assert.match(commands[0], /^capture-pane -p -t 'ff-2:agent\.0'/);
    assert.match(commands[1], /^send-keys -t 'ff-2:agent\.0' 'Enter'/);
  });

  it('resolveLaunchBlockerWithFreshEvidence maps a cursor workspace-trust capture to the a key', async () => {
    const cursorPane = `
  ▶ [a] Trust this workspace
    [q] Quit
  Use arrow keys to navigate
`;
    const commands: string[] = [];
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'cursor',
      target: 'ff-1:agent.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'ff-1:agent.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        return { exitCode: 0, stdout: tmuxCommand.startsWith('capture-pane') ? cursorPane : '' };
      },
    });
    assert.deepEqual(result, { outcome: 'sent', key: 'a' });
    assert.match(commands[1], /^send-keys -t 'ff-1:agent\.0' 'a'/);
  });

  it('resolveLaunchBlockerWithFreshEvidence selects Claude workspace trust and confirms it', async () => {
    const claudePane = `
 Accessing workspace:
 /Volumes/FD/dev/metamask/metamask-extension-1
 Is this a project you created or one you trust?
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm
`;
    const commands: string[] = [];
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'claude',
      target: 'mme-1:dev.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'mme-1:dev.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        return { exitCode: 0, stdout: tmuxCommand.startsWith('capture-pane') ? claudePane : '' };
      },
    });
    assert.deepEqual(result, { outcome: 'sent', key: 'Down' });
    assert.match(commands[1], /^send-keys -t 'mme-1:dev\.0' 'Down' 'Enter'/);
  });

  it('refreshes and trusts changed Codex repository hooks', async () => {
    const codexPane = `
  Hooks need review
  1. Review hooks
  │ 2. Trust all and continue
  3. Continue without trusting (hooks won't run)
  Press enter to confirm or esc to go back
`;
    assert.deepEqual(detectRunnerLaunchBlocker(codexPane, 'codex'), {
      kind: 'hooks-review',
      summary: 'Codex is waiting for repository hook review before the chat input is available.',
      autoAction: 'codex-refresh-hooks-and-trust',
    });

    const commands: string[] = [];
    let refreshed = false;
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'codex',
      target: 'core-2:review.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'core-2:review.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        return { exitCode: 0, stdout: tmuxCommand.startsWith('capture-pane') ? codexPane : '' };
      },
      refreshCodexHooks: async () => {
        refreshed = true;
      },
    });

    assert.equal(refreshed, true);
    assert.deepEqual(result, { outcome: 'sent', key: '2' });
    assert.match(commands[1], /^send-keys -t 'core-2:review\.0' '2' 'Enter'/);
  });

  it('detects and skips a live Codex update prompt', async () => {
    const codexPane = `
  Update available! 0.152.0 -> 0.152.1
  1. Update now (runs npm install)
  2. Skip
  3. Skip until next version
  Press enter to continue
`;
    assert.deepEqual(detectRunnerLaunchBlocker(codexPane, 'codex'), {
      kind: 'update-available',
      summary: 'Codex is waiting for an update choice before the chat input is available.',
      autoAction: 'codex-skip-update',
    });
    assert.equal(runnerLaunchBlockerAutoActionKey('codex-skip-update'), '2');

    const commands: string[] = [];
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'codex',
      target: 'mm-3:agent.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'mm-3:agent.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        return { exitCode: 0, stdout: tmuxCommand.startsWith('capture-pane') ? codexPane : '' };
      },
    });
    assert.deepEqual(result, { outcome: 'sent', key: '2' });
    assert.match(commands[1], /^send-keys -t 'mm-3:agent\.0' '2' 'Enter'/);
  });

  it('ignores a Codex update menu left above the live composer', () => {
    const pane = `
  1. Update now
  2. Skip
  3. Skip until next version
  Press enter to continue

  › Ask Codex to do anything
`;
    assert.equal(detectRunnerLaunchBlocker(pane, 'codex'), null);
  });

  it('resolveLaunchBlockerWithFreshEvidence never sends without fresh deterministic evidence', async () => {
    const commands: string[] = [];
    const result = await resolveLaunchBlockerWithFreshEvidence({
      runnerId: 'grok',
      target: 'ff-2:agent.0',
      logPrefix: 'test',
      sendKeys: async (keys) => {
        commands.push("send-keys -t 'ff-2:agent.0' " + keys);
        return { exitCode: 0, stdout: '' };
      },
      exec: async (tmuxCommand) => {
        commands.push(tmuxCommand);
        // Fresh capture shows a ready pane — the trust prompt is gone.
        return { exitCode: 0, stdout: 'grok> awaiting your instructions' };
      },
    });
    assert.deepEqual(result, { outcome: 'no-fresh-evidence' });
    assert.equal(commands.length, 1);
    assert.match(commands[0], /^capture-pane/);
  });

  it('resolveLaunchBlockerWithFreshEvidence surfaces a failed send instead of swallowing it', async () => {
    const grokPane = `
  ┃  Run Grok Build in a project directory?
  ┃  1 (○) farmslot-grok-probe (current)
  ┃  ↑/↓ navigate · y copy                                    Enter:submit
`;
    await assert.rejects(
      () =>
        resolveLaunchBlockerWithFreshEvidence({
          runnerId: 'grok',
          target: 'ff-2:agent.0',
          logPrefix: 'test',
          sendKeys: async () => ({ exitCode: 1, stdout: '', stderr: 'no such pane' }),
          exec: async (tmuxCommand) =>
            tmuxCommand.startsWith('capture-pane')
              ? { exitCode: 0, stdout: grokPane }
              : { exitCode: 1, stdout: '', stderr: 'no such pane' },
        }),
      /Failed to apply trust confirmation Enter in ff-2:agent\.0: no such pane/,
    );
  });

  it('classifies auth blockers without assigning an unsafe auto action', () => {
    const pane = 'Authentication expired. Please run cursor-agent login to continue.';
    assert.deepEqual(detectRunnerLaunchBlocker(pane, 'cursor'), {
      kind: 'auth-required',
      summary: 'cursor requires login/authentication before Farmslot can deliver the task prompt.',
      autoAction: null,
    });
  });

  it('classifies real Claude and Codex expired-auth prompts', () => {
    const panes = [
      { runner: 'claude', text: 'OAuth token has expired. Please run /login.' },
      { runner: 'claude', text: 'Invalid API key · please run /login' },
      { runner: 'claude', text: 'Login expired. Please re-authenticate.' },
      { runner: 'codex', text: 'Session expired. Run codex login to reauthenticate.' },
      { runner: 'codex', text: 'Authentication is required to continue.' },
      { runner: 'cursor', text: 'Login is required before starting a session.' },
      // Rendered with the runner's own glyphs, as the panes show them.
      { runner: 'claude', text: '⏺ Please run /login · API Error: 403 Request not allowed' },
      { runner: 'claude', text: '  ⎿  OAuth token revoked · Please run /login' },
      {
        runner: 'codex',
        text: '■ Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
      },
    ];

    for (const { runner, text } of panes) {
      assert.deepEqual(detectRunnerLaunchBlocker(text, runner), {
        kind: 'auth-required',
        summary: `${runner} requires login/authentication before Farmslot can deliver the task prompt.`,
        autoAction: null,
      });
      assert.equal(readPaneStateFromCapture(text, runner).launchBlocker, 'auth-required');
    }
  });

  it('classifies codex usage-limit banners as launch blockers', () => {
    const pane = [
      '╭──────────────────────────────────────╮',
      "│ You've reached your usage limit.      │",
      '│ Your limit resets at 3:00 PM.         │',
      '╰──────────────────────────────────────╯',
    ].join('\n');
    assert.deepEqual(detectRunnerLaunchBlocker(pane, 'codex'), {
      kind: 'usage-limit',
      summary:
        'codex hit a usage/rate limit — the composer will not accept prompts until the limit resets.',
      autoAction: null,
    });
  });

  it('classifies weekly-limit-reached banners as usage-limit blockers', () => {
    const pane = 'Weekly limit reached. Upgrade or wait for the limit to reset.';
    assert.equal(detectRunnerLaunchBlocker(pane, 'claude')?.kind, 'usage-limit');
  });

  it('classifies Grok exhausted-balance and weekly-limit banners as usage-limit blockers', () => {
    const pane = [
      'Turn failed: Request failed (402): Grok Build usage balance exhausted',
      'You hit your weekly limit.',
      '3 (○) Try Again',
    ].join('\n');
    assert.equal(detectRunnerLaunchBlocker(pane, 'grok')?.kind, 'usage-limit');
  });

  it('does not classify ordinary limit prose as a usage-limit blocker', () => {
    const pane = [
      'Applied rate limiting to the API client with a token bucket.',
      'The session limit config option defaults to 50.',
      'The weekly limit was reached in tests before the fix landed.',
      'The limit resets in cleanup between test cases.',
      "You've reached your desired coverage limit in tests.",
      'Added handling for weekly limit reached errors in the retry path.',
      '› ',
    ].join('\n');
    assert.equal(detectRunnerLaunchBlocker(pane, 'codex'), null);
  });

  it('ignores usage-limit banners that scrolled out of the pane tail', () => {
    const lines = ["You've reached your usage limit."];
    for (let i = 0; i < 25; i++) lines.push(`transcript line ${i}`);
    lines.push('› ');
    assert.equal(detectRunnerLaunchBlocker(lines.join('\n'), 'codex'), null);
  });

  it('does not classify optional MCP login warnings as runner auth blockers', async () => {
    const pane = [
      'MCP startup failed: handshaking with MCP server failed',
      'The sentry MCP server is not logged in. Run `codex mcp login sentry`.',
    ].join('\n');

    assert.equal(detectRunnerLaunchBlocker(pane, 'codex'), null);
  });

  it('does not classify generic unauthorized app output as runner auth blockers', () => {
    const pane = [
      'gh api returned HTTP 401: Unauthorized',
      'app log: session expired for test fixture',
      '❯ ',
    ].join('\n');

    assert.equal(detectRunnerLaunchBlocker(pane, 'codex'), null);
  });

  it('does not combine auth words across unrelated lines of leftover pane prose', () => {
    // Prior worker's recap left on screen: "auth" and "needed" live on separate
    // lines and neither line is itself an auth blocker. Flattening the whole pane
    // used to merge them into one false auth-required match.
    const pane = [
      'writes need auth + hit a hook, and two things stacked:',
      '1. osxkeychain credential helper blocks waiting for keychain access.',
      'Install the observability hooks where needed before launch.',
      '❯ ',
    ].join('\n');

    assert.equal(detectRunnerLaunchBlocker(pane, 'claude'), null);
  });

  it('does not classify a lane quoting an auth error in prose as a runner auth blocker', () => {
    // cx-tcompare's answer as lane-send saw it on 10-18; the send was refused as auth-required.
    const pane = [
      '⏺ Claude/opus workers ran fine on macpro as recently as six hours ago, so the SSH "OAuth expired" result is likely just a locked keychain rather than a real logout. Now checking if any cursor workers',
      '  - macpro, over SSH only: cursor-agent reports "login keychain is locked", and claude reports "OAuth session expired and could not be refreshed". An SSH session can\'t read the login keychain, and',
      '❯ ',
    ].join('\n');

    assert.equal(detectRunnerLaunchBlocker(pane, 'claude'), null);
    assert.equal(readPaneStateFromCapture(pane, 'claude').launchBlocker, null);
  });

  it('does not classify shell launch command text with auth.json paths as runner auth blockers', () => {
    const pane = [
      'export DISABLE_OMC=1 DISABLE_OMX=1; ASDF_SHIMS="${ASDF_DATA_DIR:-$HOME/.asdf}/shims"; if [ -d "$ASDF_SHIMS" ]; then export PATH="$ASDF_SHIMS:$PATH"; fi &&',
      "(node '/Users/deeeed/dev/farmslot/scripts/install-runner-observability.mjs' --runner 'codex' --repo '/Users/deeeed/dev/farmslot-wt/farmslot-3' --runtime-dir '.sandbox/farmslot-farm/agent' --slot-id 'macwork-ff-3' || echo '[farmslot-observability] install failed; continuing without hooks' >&2) && unset CLAUDECODE && cd '/Users/deeeed/dev/farmslot-wt/farmslot-3' && if [ -e '/Users/deeeed/dev/farmslot-wt/farmslot-3/.sandbox/farmslot-farm/agent/codex-home/auth.json' ]; then export CODEX_HOME='/Users/deeeed/dev/farmslot-wt/farmslot-3/.sandbox/farmslot-farm/agent/codex-home'; fi && /Users/deeeed/.npm-global/bin/codex --model gpt-5.5",
      '╭───────────────────────────────────────────╮',
      '│ >_ OpenAI Codex (v0.144.0)                │',
      '╰───────────────────────────────────────────╯',
      '• You have 3 usage limit resets available. Run /usage to use one.',
      '› Find and fix a bug in @filename',
    ].join('\n');

    assert.equal(detectRunnerLaunchBlocker(pane, 'codex'), null);
    assert.equal(readPaneStateFromCapture(pane, 'codex').launchBlocker, null);
  });

  it('detects Codex instructions buffered at the live composer without progress', async () => {
    const message = await dispatchPrompt('temp/tasks/fix/demo/REVIEW-FIX.md');
    const pane = `
• Current TASK.md status is already done.

› codex --continue
  ${message}

  gpt-5.5 medium fast · branch · Context 17% left · 25.3M in · 37.1K out
`;
    assert.equal(runnerPaneHasPendingInstruction(pane, message, 'codex'), true);
  });

  it('does not treat a submitted Codex instruction with progress as pending', async () => {
    const message = await dispatchPrompt('temp/tasks/fix/demo/REVIEW-FIX.md');
    const pane = `
› ${message}

• UserPromptSubmit hook (completed)
• Working (2s • esc to interrupt)

  gpt-5.5 medium fast · branch · Context 17% left
`;
    assert.equal(runnerPaneHasPendingInstruction(pane, message, 'codex'), false);
    assert.equal(runnerPaneHasProgressAfterInstruction(pane, message), true);
  });

  it('accepts prompt delivery when Codex immediately starts working and no marker remains visible', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/proj-1043/REVIEW.md');
    const before = `
╭────────────────────────────╮
│ >_ OpenAI Codex            │
╰────────────────────────────╯

› Improve documentation in @filename

  gpt-5.5 medium fast · branch · Context 90% left
`;
    const after = `
╭────────────────────────────╮
│ >_ OpenAI Codex            │
╰────────────────────────────╯

• SessionStart hook (completed)
• Explored
  └ Read REVIEW.md
• Working (3s • esc to interrupt)

  gpt-5.5 medium fast · branch · Context 89% left
`;

    assert.equal(runnerPaneShowsPromptAccepted(after, before, message, 'REVIEW.md', 'codex'), true);
  });

  it('does not mistake stale busy text before a buffered Codex instruction for progress', async () => {
    const message = await dispatchPrompt('temp/tasks/fix/demo/REVIEW-FIX.md');
    const pane = `
• Working (12s • esc to interrupt)

› ${message}

  gpt-5.5 high fast · ~/dev/repo
`;
    assert.equal(runnerPaneHasProgressAfterInstruction(pane, message), false);
    assert.equal(runnerPaneHasBufferedInstruction(pane, message, 'codex'), true);
  });

  it('does not accept Codex post-launch prompt delivery when Enter was dropped', async () => {
    const message = await dispatchPrompt('.task/fix/30728-0529-130215/REVIEW.md');
    const before = `
╭─────────────────────────────────────────────────────╮
│ >_ OpenAI Codex                                     │
╰─────────────────────────────────────────────────────╯

  gpt-5.5 high fast · ~/dev/example-app/example-mobile-5
`;
    const after = `
╭─────────────────────────────────────────────────────╮
│ >_ OpenAI Codex                                     │
╰─────────────────────────────────────────────────────╯

› ${message}


  gpt-5.5 high fast · ~/dev/example-app/example-mobile-5
`;

    assert.equal(runnerPaneHasBufferedInstruction(after, message, 'codex'), true);
    assert.equal(
      runnerPaneShowsPromptAccepted(after, before, message, 'REVIEW.md', 'codex'),
      false,
    );
  });

  it('accepts Claude post-launch prompt delivery once the prompt is in transcript history', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-1043-0608-144339/REVIEW.md');
    const before = `
 ▐▛███▜▌   Claude Code v2.1.162

❯ 
`;
    const after = `
 ▐▛███▜▌   Claude Code v2.1.162

❯ ${message}

✽ Any future Claude turn label can appear here…

───────────────────────────────────────────────────────────────────────────────
❯ 
───────────────────────────────────────────────────────────────────────────────
  [OMC#4.14.4] | session:0m | ctx:0%
`;

    assert.equal(runnerPaneHasBufferedInstruction(after, message, 'claude'), false);
    assert.equal(
      runnerPaneShowsPromptAccepted(after, before, message, 'REVIEW.md', 'claude'),
      true,
    );
  });

  it('recognizes a Claude review task that is already executing during readiness wait', async () => {
    const message = await dispatchPrompt('.task/feat/tat-3215-0622-110508/REVIEW.md');
    const pane = `
⏺ Update(.task/feat/tat-3215-0622-110508/REVIEW.md)
  ⎿  Added 1 line, removed 1 line

⏺ Bash(git diff main...HEAD --stat)
  ⎿  Running…

✻ Spinning… (28s · ↓ 643 tokens)

───────────────────────────────────────────────────────────────────────────────
❯
───────────────────────────────────────────────────────────────────────────────
  fs · Opus 4.8 · ctx:5%
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;

    assert.equal(runnerPaneShowsTaskAlreadyRunning(pane, message, 'REVIEW.md', 'claude'), true);
  });

  it('recognizes Claude Effecting progress labels during readiness wait', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3463-0630-074758/REVIEW.md');
    const pane = `
❯ Follow the checklist in temp/tasks/feat/tat-3463-0630-074758/REVIEW.md. After each step, run
  temp/tasks/feat/tat-3463-0630-074758/mark N before continuing.

✻ Effecting… (1m 24s · thought for 2s)

───────────────────────────────────────────────────────────────────────────────
  fs · Opus 4.8 · ctx:5%
`;

    assert.equal(runnerPaneShowsTaskAlreadyRunning(pane, message, 'REVIEW.md', 'claude'), true);
  });

  it('recognizes Claude Churning progress labels during readiness wait', async () => {
    const message = await dispatchPrompt('.task/feat/manual-000107/TASK.md');
    const pane = `
❯ Follow the checklist in .task/feat/manual-000107/TASK.md.

✻ Churning… (4s · ↓ 107 tokens)

───────────────────────────────────────────────────────────────────────────────
❯
───────────────────────────────────────────────────────────────────────────────
  ● high · /effort
`;

    assert.equal(runnerPaneShowsTaskAlreadyRunning(pane, message, 'TASK.md', 'claude'), true);
  });

  it('recognizes a Codex task already executing (animated "Working (…)" timer) during readiness wait', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3215-0601-200704/TASK.md');
    const pane = `
• Read temp/tasks/feat/tat-3215-0601-200704/TASK.md
• Explored
  └ Read recipe-quality.md, demo-red-banner.recipe.json
• Working (2m 02s • esc to interrupt)

› Use /skills to list available skills
  gpt-5.5 default · ~/dev/farmslot-wt/farmslot-2
`;

    // Regression: codex was excluded from the progress detector, so the readiness gate
    // never saw "task already running" and falsely timed out against the animated timer.
    assert.equal(runnerPaneShowsTaskAlreadyRunning(pane, message, 'TASK.md', 'codex'), true);
  });

  it('does not flag an idle Codex prompt as a task already running', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3215-0601-200704/TASK.md');
    const idlePane = `
› Use /skills to list available skills
  gpt-5.5 default · ~/dev/farmslot-wt/farmslot-2
`;

    assert.equal(runnerPaneShowsTaskAlreadyRunning(idlePane, message, 'TASK.md', 'codex'), false);
  });

  it('detects a Codex task already executing so the send-retry loop skips a duplicate send', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/28-0629-224637/TASK.md');
    // Real incident: attempt 1 was accepted (codex Working) but its verify window closed
    // before "Working" rendered, so the loop re-sent and the duplicate landed as a queued
    // draft. The send loop now re-checks this guard before each send.
    const pane = `
• Ran .sandbox/farmslot-farm/worker-task/feat/28-0629-224637/mark 6
• I'm running the baseline recipe now.
• Working (3m 35s • esc to interrupt) · 1 background terminal running
› Follow the checklist in temp/tasks/feat/28-0629-224637/TASK.md. After each step, run mark N before continuing.
  tab to queue message                                                          87% context left
`;
    assert.equal(runnerPaneShowsTaskAlreadyRunning(pane, message, 'TASK.md', 'codex'), true);
  });

  it('accepts post-launch prompt delivery when the runner queues it for the next tool call', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3307-0609-103547/TASK.md');
    const before = `
⏺ Working (6s • esc to interrupt)
`;
    const after = `
• Messages to be
  submitted
  after next
  tool call
  ↳ ${message}

› Ask Codex to do anything
`;

    assert.equal(runnerPaneHasQueuedInstruction(after, message), true);
    assert.equal(runnerPaneShowsPromptAccepted(after, before, message, 'TASK.md', 'claude'), true);
  });

  it('never counts a prompt left unsent in a busy Codex composer as delivered', () => {
    const prompt = 'Read .agent/tasks/feat/tat-0000/REVIEW-FIX.md and fix every finding.';
    // Captured Codex 0.162.1 panes around a busy turn; local paths replaced by <path>.
    const turn = `› Run the shell command "sleep 60" exactly once, then reply DONE.\n\n• I’ll run sleep 60 once, then reply DONE.\n\n`;
    const busy = `${turn}• Working (40s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close\n\n`;
    const footer = `\n\n  GPT-6.1-Sol low · <path> · …\n`;
    const unsent = `${busy}› ${prompt}${footer}  tab to queue message\n`;
    const pasted = `${busy}› [Pasted Content 1423 chars]${footer}  tab to queue message\n`;
    const accepted = `${turn}• DONE\n\n  Worked for 1m 6s • 12:30 AM\n\n› ${prompt}\n\n• Working (1s • esc to interrupt)\n\n› Ask Codex to do anything${footer}  ? for shortcuts\n`;
    const steered = `${busy}• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ ${prompt}\n\n› Ask Codex to do anything${footer}  ? for shortcuts\n`;
    assert.equal(
      runnerPaneShowsPromptAccepted(unsent, busy, prompt, 'REVIEW-FIX.md', 'codex'),
      false,
    );
    assert.equal(
      runnerPaneShowsPromptAccepted(pasted, busy, prompt, 'REVIEW-FIX.md', 'codex'),
      false,
    );
    assert.equal(
      runnerPaneShowsPromptAccepted(accepted, busy, prompt, 'REVIEW-FIX.md', 'codex'),
      true,
    );
    assert.equal(
      runnerPaneShowsPromptAccepted(steered, busy, prompt, 'REVIEW-FIX.md', 'codex'),
      true,
    );
  });

  it('never treats a queue hint, postponed follow-up or Claude queue placeholder as delivery', () => {
    const message =
      'Read temp/tasks/feat/tat-3215-0601-200704/TASK.md and execute all steps. Mark each checkbox as you complete it.';
    // Captured Codex composer: the text was never submitted while the turn stayed busy.
    const unsent = `
› ${message}


  tab to queue message                                                                                                100% context left
`;
    // Captured Codex Tab postponement: follow-up input waits for the turn to end.
    const postponed = `
• Working (11m 34s • esc to interrupt) · 1 background terminal running · /ps to…

• Queued follow-up inputs
  ↳ ${message}
    ⇧← edit last queued message
                                             ⚠ weekly limit: 11% left · /status

› Ask Codex to do anything

  ← for agents · ? for shortcuts                      ⚠ 3 warnings · f2 to view
`;
    // Captured Claude busy turn: its own queue placeholder holds no proof for this prompt.
    const rule = '─'.repeat(40);
    const claudeQueued = `
❯ ${message}
  ctrl+x ctrl+s to send now
✳ Determining… (22s · ↓ 159 tokens)
${rule}
❯ Press up to edit queued messages
${rule}
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents
`;
    for (const pane of [unsent, postponed, claudeQueued]) {
      assert.equal(runnerPaneHasQueuedInstruction(pane, message), false);
    }
    assert.equal(runnerPromptSubmitKey('codex'), 'Enter');
    assert.equal(runnerPromptSubmitKey('claude'), 'Enter');
    assert.equal(runnerPromptSubmitKey('cursor'), 'C-m');
  });

  it('submits instead of duplicating a post-launch prompt when Cursor already shows the TASK marker', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-1043-0608-144339/TASK.md');
    const pane = `
  Follow-ups
  - Read temp/tasks/feat/tat-1043-0608-144339/TASK.md and execute all steps.

  Composer 2.5 · 83.9% · Auto-run
`;

    assert.equal(
      runnerPaneShouldSubmitExistingInstruction(pane, message, 'TASK.md', 'cursor', {
        allowMarkerOnly: false,
      }),
      false,
    );
    assert.equal(
      runnerPaneShouldSubmitExistingInstruction(pane, message, 'TASK.md', 'cursor', {
        allowMarkerOnly: true,
      }),
      true,
    );
  });

  it('does not submit from marker-only text when the marker is stale above the live composer', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-1043-0608-144339/TASK.md');
    const pane = `
  Old transcript
  - Read temp/tasks/feat/tat-1043-0608-144339/TASK.md and execute all steps.










  Cursor Agent
  → Plan, search, build anything
`;

    assert.equal(
      runnerPaneShouldSubmitExistingInstruction(pane, message, 'TASK.md', 'cursor', {
        allowMarkerOnly: true,
      }),
      false,
    );
  });

  it('accepts Cursor prompt delivery when the latest duplicate prompt occurrence has live progress', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3303-0608-192956/TASK.md');
    const before = `
  Cursor Agent
  → Plan, search, build anything
`;
    const after = `
  ${message}

  Reading the task file and executing its steps.

    Read temp/tasks/feat/tat-3303-0608-192956/TASK.md

 ┌─ follow-ups ─────────────────────────────────────────────────────────────┐
 │ ○ ${message}                                                             │
 └──────────────────────────────────────────────────────────────────────────┘

 ⠰⠰ Reading  474 tokens
`;

    assert.equal(runnerPaneHasProgressAfterInstruction(after, message), true);
    assert.equal(runnerPaneHasBufferedInstruction(after, message, 'cursor'), false);
    assert.equal(runnerPaneShowsPromptAccepted(after, before, message, 'TASK.md', 'cursor'), true);
  });

  it('accepts Cursor delivery when current tail status is reading despite a duplicate follow-up', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3303-0608-192956/TASK.md');
    const before = `
  Cursor Agent
  → Plan, search, build anything
`;
    const after = `
  Cursor Agent
  v2026.06.04-5fd875e

  ${message}

  I'll read the task file first, then work through each step and mark checkboxes as they're completed.

    Read temp/tasks/feat/tat-3303-0608-192956/TASK.md

 ┌─ follow-ups ─────────────────────────────────────────────────────────────┐
 │ ○ ${message}                                                             │
 │ enter send now · ↑ edit · esc cancel                                     │
 └──────────────────────────────────────────────────────────────────────────┘

 ⠀⠞ Reading  487 tokens

  → ${message}

  Composer 2.5 · Auto-run
`;

    assert.equal(runnerPaneHasBufferedInstruction(after, message, 'cursor'), true);
    assert.equal(runnerPaneShowsPromptAccepted(after, before, message, 'TASK.md', 'cursor'), true);
  });

  it('does not accept stale Cursor progress before a later buffered duplicate prompt', async () => {
    const message = await dispatchPrompt('temp/tasks/feat/tat-3303-0608-192956/TASK.md');
    const before = `
  Cursor Agent
  → Plan, search, build anything
`;
    const after = `
  ${message}

  Reading the task file and executing its steps.

  → ${message}

  Composer 2.5 · Auto-run
`;

    assert.equal(runnerPaneHasProgressAfterInstruction(after, message), false);
    assert.equal(runnerPaneHasBufferedInstruction(after, message, 'cursor'), true);
    assert.equal(runnerPaneShowsPromptAccepted(after, before, message, 'TASK.md', 'cursor'), false);
  });

  it('detects Codex instructions buffered after tmux wraps long task paths', async () => {
    const message = await dispatchPrompt(
      'temp/tasks/fix/eval-bf5e8c3f61bd-clean-extension-42435-harness-4d24c9dd-5057557b-0525-022117/REVIEW-FIX.md',
    );
    const pane = `
• Waiting for background terminal (2m 08s • esc to interrupt)

› ${message}

  gpt-5.5 high fast · ~/dev/example-app/example-browser-1
`;
    assert.equal(runnerPaneHasPendingInstruction(pane, message, 'codex'), true);
    assert.equal(runnerPaneHasBufferedInstruction(pane, message, 'codex'), true);
  });

  it('matches Cursor Agent process patterns without making unknown runners inherit Cursor semantics', () => {
    assert.equal(runnerProcessPattern('cursor').test('agent'), true);
    assert.equal(
      runnerProcessPattern('cursor').test('/Users/me/.local/bin/agent --model composer-2.5'),
      true,
    );
    assert.equal(
      runnerProcessPattern('cursor').test('/usr/local/bin/cursor-agent --model composer-2.5'),
      true,
    );
    assert.equal(runnerProcessPattern('cursor').test('ssh-agent'), false);
    assert.equal(runnerProcessPattern('cursor').test('gpg-agent'), false);
    assert.equal(runnerProcessPattern('cursor').test('pkg-agent'), false);
    assert.equal(runnerProcessPattern('aider').test('agent'), false);
  });

  it('accepts composer-2.5, cursor-grok-4.5-high-fast, and account-specific model names', () => {
    assert.equal(runnerSupportsModel('cursor', DEFAULT_CURSOR_MODEL), true);
    assert.equal(
      getRunnerDefinition('cursor').nativeChoices?.models.includes('grok-4.7-xhigh'),
      true,
    );
    assert.equal(runnerSupportsModel('cursor', 'cursor-grok-4.5-high-fast'), true);
    assert.equal(runnerSupportsModel('cursor', 'sonnet-4-thinking'), true);
    assert.equal(getRunnerDefinition('cursor').acceptsModel?.(null as any), false);
  });
});

describe('pre-task launch blocker resolution', () => {
  it('is only enabled for runners that need argv-prompt blockers cleared before task start', () => {
    assert.equal(runnerResolvesPreTaskLaunchBlockers('cursor'), true);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('codex'), false);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('claude'), false);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('grok'), false);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('opencode'), false);
    assert.equal(runnerResolvesPreTaskLaunchBlockers('none'), false);
  });
});

describe('grok runner', () => {
  it('is registered as an interactive runner with the shared Grok default model', () => {
    const def = getRunnerDefinition('grok');
    assert.equal(def.id, 'grok');
    assert.equal(def.defaultLaunchMode, 'interactive');
    assert.equal(runnerDefaultModel('grok'), DEFAULT_GROK_MODEL);
    assert.equal(def.nativeChoices?.models.includes('grok-4.7'), true);
  });

  it('uses post-launch prompt delivery and remains tmux-steerable', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('grok'), true);
    assert.equal(runnerSupportsInteractivePrompt('grok'), true);
    assert.equal(runnerSupportsTmuxNudges('grok'), true);
    assert.equal(runnerContinueCommand('grok'), null);
    assert.equal(getRunnerDefinition('grok').requiresBusyComposerPoll, true);
    assert.equal(getRunnerDefinition('grok').observabilityScope, 'event-driven');
    assert.equal(runnerPersistsSessionFiles('grok'), true);
  });

  it('recognizes Grok TUI waiting lines as nudge opportunities', () => {
    assert.equal(runnerLineLooksWaiting('send a message', 'grok'), true);
    assert.equal(runnerLineLooksWaiting('type a message', 'grok'), true);
    assert.equal(
      runnerLineLooksWaiting(
        '│ ❯                                                                        │',
        'grok',
      ),
      true,
    );
    assert.equal(runnerLineLooksWaiting('→ Plan, search, build anything', 'grok'), false);
  });

  it('does not treat echoed Grok task text after ❯ as waiting for input', () => {
    assert.equal(
      runnerLineLooksWaiting(
        '❯ Follow the checklist in .sandbox/farmslot-farm/worker-task',
        'grok',
      ),
      false,
    );
  });

  it('treats Grok Starting session as not idle for post-launch prompt delivery', () => {
    const coldStart = `
    ⠋ Starting session… 5.0s

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;
    assert.equal(grokPaneShowsColdStartSession(coldStart, 'grok'), true);
    assert.equal(runnerPaneLooksIdle(coldStart.split('\n'), 'grok'), false);
  });

  it('ignores stale Grok startup lines before the live composer', () => {
    const pane = `
     #1 Reply exactly OK.

    mcp (14/15)
    ⠋ Starting session… 5.0s

     #2 Summarize the previous task.

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;

    assert.equal(detectRunnerLaunchBlocker(pane, 'grok'), null);
    assert.equal(grokPaneShowsColdStartSession(pane, 'grok'), false);
    assert.equal(runnerPaneLooksIdle(pane.split('\n'), 'grok'), true);
  });

  it('still defers Grok prompt delivery while the live session is starting', () => {
    const coldStart = `
     #1 Reply exactly OK.

    mcp (14/15)
    ⠋ Starting session… 5.0s

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;

    assert.equal(detectRunnerLaunchBlocker(coldStart, 'grok')?.kind, 'mcp-init');
    assert.equal(runnerPaneLooksIdle(coldStart.split('\n'), 'grok'), false);
  });

  it('still detects Grok MCP status rendered above transcript history', () => {
    const pane = `
  feat/demo worktree ~/dev/farmslot-wt/farmslot-3 │ ⠼ MCP (14/15) │ 10K / 512K │ +1 │


     #1 Follow the checklist in TASK.md.

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;

    assert.equal(detectRunnerLaunchBlocker(pane, 'grok')?.kind, 'mcp-init');
    assert.equal(runnerPaneLooksIdle(pane.split('\n'), 'grok'), false);
  });

  it('recognizes Grok buffered prompts and submitted progress', () => {
    const message = 'Reply exactly OK and do not edit files.';
    const buffered = `
  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯ Reply exactly OK and do not edit files.                                │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;
    const submitted = `
     #1 Reply exactly OK and do not edit files.

    ⠋ Starting session… 5.0s

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────────────────────── Grok Build ─╯
`;

    assert.equal(runnerPaneHasPendingInstruction(buffered, message, 'grok'), true);
    assert.equal(runnerPaneShowsPromptAccepted(submitted, buffered, message, '', 'grok'), true);
  });

  it('does not treat Grok transcript history alone as a pre-send duplicate', () => {
    const message = 'Follow the checklist in TASK.md and mark each step done.';
    const transcriptOnly = `
     #1 Follow the checklist in TASK.md and mark each step done.

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────── Grok Build ─╯
`;
    assert.equal(runnerPaneShowsSubmittedInstruction(transcriptOnly, message, 'grok'), true);
    assert.equal(
      runnerPaneShowsPreSendDuplicateInstruction(transcriptOnly, message, 'grok'),
      false,
    );
  });

  it('treats Grok progress with the instruction as a pre-send duplicate', () => {
    const message = 'Reply exactly OK and do not edit files.';
    const running = `
     #1 Reply exactly OK and do not edit files.

    ⠋ Starting session… 5.0s

  ╭──────────────────────────────────────────────────────────────────────────╮
  │ ❯                                                                        │
  ╰───────────────────────────────────────────── Grok Build ─╯
`;
    assert.equal(runnerPaneShowsPreSendDuplicateInstruction(running, message, 'grok'), true);
  });

  it('does not treat Claude transcript history alone as a pre-send duplicate', () => {
    const message = 'Follow the checklist in TASK.md and mark each step done.';
    const transcriptOnly = `
❯ Follow the checklist in TASK.md and mark each step done.

✻ Worked for 2m 10s

────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────
`;
    assert.equal(runnerPaneShowsSubmittedInstruction(transcriptOnly, message, 'claude'), true);
    assert.equal(
      runnerPaneShowsPreSendDuplicateInstruction(transcriptOnly, message, 'claude'),
      false,
    );
  });

  it('treats Claude progress with the instruction as a pre-send duplicate', () => {
    const message = 'Follow the checklist in TASK.md and mark each step done.';
    const running = `
❯ Follow the checklist in TASK.md and mark each step done.

✻ Working… (esc to interrupt)
`;
    assert.equal(runnerPaneShowsPreSendDuplicateInstruction(running, message, 'claude'), true);
  });
});

describe('custom runner fallback behavior', () => {
  it('uses the raw custom runner name as the process matcher source', () => {
    assert.equal(runnerProcessPatternSource('aider'), 'aider');
  });

  it('uses the broad catch-all when no runner is specified', () => {
    const pattern = runnerProcessPatternSource(undefined);
    for (const command of ['claude', 'codex', '/opt/cursor-agent', '/opt/agent', '/opt/grok']) {
      assert.match(command, new RegExp(pattern));
    }
    assert.doesNotMatch('/usr/bin/node', new RegExp(pattern));
    assert.deepEqual(runnerIdsRequiringExplicitTerminationIdentity(), ['cursor']);
    assert.equal(runnerIdsSafeForUnattributedTermination().includes('cursor'), false);
  });
});

describe('pane command runner matching', () => {
  it('names one runner for its own binary and never cursor for a generic agent', () => {
    assert.deepEqual(runnerIdsMatchingPaneCommand('claude.exe'), ['claude']);
    assert.deepEqual(runnerIdsMatchingPaneCommand('codex'), ['codex']);
    assert.deepEqual(runnerIdsMatchingPaneCommand('pi'), ['pi']);
    assert.deepEqual(runnerIdsMatchingPaneCommand('agent'), []);
    assert.deepEqual(runnerIdsMatchingPaneCommand('cursor-agent'), []);
    assert.deepEqual(runnerIdsMatchingPaneCommand('zsh'), []);
    assert.deepEqual(runnerIdsMatchingPaneCommand(undefined), []);
  });

  it('reports every hit so callers can treat an ambiguous command as unknown', () => {
    assert.deepEqual(runnerIdsMatchingPaneCommand('claude-codex'), ['claude', 'codex']);
  });
});

describe('mobile key profiles', () => {
  const interactive = ['claude', 'codex', 'cursor', 'grok', 'pi'] as const;
  const allKeys = () => interactive.flatMap((id) => [...RUNNER_MOBILE_KEY_PROFILES[id].keys]);

  it('interactive runners reference the shared table; exec runners declare none', () => {
    for (const id of interactive) {
      const profile = getRunnerDefinition(id).mobileKeyProfile;
      assert.equal(profile, RUNNER_MOBILE_KEY_PROFILES[id]);
      assert.equal(profile?.runnerId, id);
      assert.equal(runnerMobileKeyProfile(id), profile);
    }
    for (const id of ['opencode', 'none', 'scripted']) {
      assert.equal(getRunnerDefinition(id).mobileKeyProfile, null);
      assert.equal(runnerMobileKeyProfile(id), null);
    }
    assert.deepEqual(
      Object.keys(KNOWN_RUNNERS).filter((id) => KNOWN_RUNNERS[id].mobileKeyProfile),
      [...interactive],
    );
  });

  it('every shipped key records the CLI version and documented binding it came from', () => {
    assert.ok(allKeys().length > 0);
    for (const key of allKeys()) {
      assert.match(key.source.cliVersion, /\d+\.\d+/, key.label);
      assert.ok(key.source.reference.trim().length > 0, key.label);
      assert.ok(key.chord.trim().length > 0, key.label);
      assert.ok(key.data.length > 0, key.label);
    }
    for (const id of interactive) {
      const labels = RUNNER_MOBILE_KEY_PROFILES[id].keys.map((key) => key.label);
      assert.equal(new Set(labels).size, labels.length, `${id} labels are unique`);
      assert.match(RUNNER_MOBILE_KEY_PROFILES[id].inventory.cliVersion, /\d+\.\d+/);
    }
  });

  it('ships the seeded Codex skip keys only when its checked sources map them', () => {
    const codex: RunnerMobileKeyProfile = RUNNER_MOBILE_KEY_PROFILES.codex;
    // codex-cli 0.162.1 documents no bindings, so Left, Shift+Left and Ctrl+[ stay out.
    assert.match(codex.inventory.reference, /none lists key bindings/);
    const seeded = new Set(['\x1b[D', '\x1b[1;2D', '\x1b']);
    assert.deepEqual(
      codex.keys.filter((key) => seeded.has(key.data) || key.chord === 'Ctrl+['),
      [],
    );
  });

  it('keeps an action label on keys whose bytes are the generic Esc', () => {
    const escKeys = allKeys().filter((key) => key.data === '\x1b');
    assert.ok(escKeys.length > 0);
    for (const key of escKeys) assert.notEqual(key.label, 'Esc');
    assert.deepEqual(
      RUNNER_MOBILE_KEY_PROFILES.cursor.keys.find((key) => key.data === '\x1b')?.label,
      'Skip',
    );
  });
});

describe('sessionArchive capability', () => {
  it('every registered runner declares it, so nothing inherits an unchecked default', () => {
    for (const [id, definition] of Object.entries(KNOWN_RUNNERS)) {
      assert.ok(
        definition.sessionArchive === 'jsonl' || definition.sessionArchive === 'none',
        `runner '${id}' declares no session archive unit`,
      );
    }
    assert.equal(runnerSessionArchiveKind('claude'), 'jsonl');
    assert.equal(runnerSessionArchiveKind('codex'), 'jsonl');
    assert.equal(runnerSessionArchiveKind('grok'), 'jsonl');
    assert.equal(runnerSessionArchiveKind('cursor'), 'none');
    assert.equal(runnerSessionArchiveKind('scripted'), 'none');
    assert.equal(runnerSessionArchiveKind('future-runner'), 'none');
  });
});

describe('persistsSessionFiles capability', () => {
  it('returns true for runners with durable usage/session files', () => {
    assert.equal(runnerPersistsSessionFiles('claude'), true);
    assert.equal(runnerPersistsSessionFiles('codex'), true);
    assert.equal(runnerPersistsSessionFiles('grok'), true);
  });

  it('returns false for runners without disk-backed session state', () => {
    assert.equal(runnerPersistsSessionFiles('opencode'), false);
    assert.equal(runnerPersistsSessionFiles('cursor'), false);
    assert.equal(runnerPersistsSessionFiles('scripted'), false);
    assert.equal(runnerPersistsSessionFiles('none'), false);
  });

  it('returns false for unknown runners (prevents session-linkage contamination)', () => {
    // Unknown runner ids must not borrow Claude's persistsSessionFiles=true —
    // otherwise dispatch scans ~/.claude|~/.codex and attaches an unrelated
    // runnerSessionPath to the run.
    assert.equal(runnerPersistsSessionFiles('aider'), false);
    assert.equal(runnerPersistsSessionFiles('future-runner'), false);
  });
});

describe('tmux-interaction helpers — unknown runner isolation', () => {
  // Unknown runners must not inherit Claude's tmux semantics (interactive
  // prompts, nudges, post-launch prompt, continuation input, process matchers).
  // Callers rely on these booleans to decide whether to send mid-session
  // input; returning Claude's values for an unknown runner would send
  // task continuations to an unrelated TUI.
  it('runnerSupportsInteractivePrompt returns false for unknown runners', () => {
    assert.equal(runnerSupportsInteractivePrompt('aider'), false);
    assert.equal(runnerSupportsInteractivePrompt('future-runner'), false);
  });

  it('runnerSupportsTmuxNudges returns false for unknown runners', () => {
    assert.equal(runnerSupportsTmuxNudges('aider'), false);
  });

  it('runnerNeedsPostLaunchPrompt returns false for unknown runners', () => {
    assert.equal(runnerNeedsPostLaunchPrompt('aider'), false);
  });

  it('runnerContinueCommand returns null for unknown runners', () => {
    assert.equal(runnerContinueCommand('aider'), null);
    assert.equal(runnerContinueCommand('future-runner'), null);
  });

  it('runnerProcessPattern falls back to runner id (not known runner matchers) for unknown runners', () => {
    // Known runners include broad process matchers — an unknown runner must not
    // match those panes on a mixed-runner machine.
    const pattern = runnerProcessPattern('aider');
    assert.ok(pattern.test('aider'), 'matches the unknown runner id itself');
    assert.equal(pattern.test('claude'), false, 'does not borrow claude matcher');
  });
});

describe('worker signals', () => {
  it('accepts completed worker SIGNAL.json as completion evidence', () => {
    assert.equal(
      runnerSignalShowsCompletion(
        JSON.stringify({
          status: 'complete',
          outcome: 'success',
          timestamp: '2026-06-06T05:56:30Z',
        }),
      ),
      true,
    );
    assert.equal(runnerSignalShowsCompletion(JSON.stringify({ status: 'done' })), true);
  });

  it('rejects incomplete or invalid worker SIGNAL.json', () => {
    assert.equal(runnerSignalShowsCompletion(JSON.stringify({ outcome: 'success' })), false);
    assert.equal(
      runnerSignalShowsCompletion(JSON.stringify({ status: 'complete', outcome: 'failure' })),
      false,
    );
    assert.equal(
      runnerSignalShowsCompletion(JSON.stringify({ status: 'failed', outcome: 'failure' })),
      false,
    );
    assert.equal(runnerSignalShowsCompletion(JSON.stringify({ status: 'blocked' })), false);
    assert.equal(runnerSignalShowsCompletion(JSON.stringify({ outcome: 'failure' })), false);
    assert.equal(runnerSignalShowsCompletion(''), false);
    assert.equal(runnerSignalShowsCompletion('{'), false);
  });
});

describe('buildLaunchCommand', () => {
  const TASK_DIR = '.task/fix/abc';
  const TASK_FILE = `${TASK_DIR}/TASK.md`;
  const PROMPT = 'Read TASK.md and execute.';

  it('exports the machine pool env before every runner launch and reload', () => {
    const vars = makeVars({ dispatchCmd: '', machineEnv: { MM_HARNESS_BIN: '/opt/mm-harness' } });
    const launch = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, { taskDir: TASK_DIR });
    assert.match(
      launch,
      /^export MM_HARNESS_BIN='\/opt\/mm-harness' && \{ .+ export PATH=.+; \} && if \[ -f /u,
    );
    const reload = buildRunnerSessionReloadCommand(vars, 'claude', 'sonnet', 'sess-1', {
      taskDir: TASK_DIR,
    });
    assert.match(
      reload,
      /^export MM_HARNESS_BIN='\/opt\/mm-harness' && \{ .+ export PATH=.+; \} && if \[ -f /u,
    );
    const codexReload = buildRunnerSessionReloadCommand(vars, 'codex', 'gpt-5.5', 'sess-2', {
      taskDir: TASK_DIR,
    });
    assert.match(
      codexReload,
      /^export MM_HARNESS_BIN='\/opt\/mm-harness' && \{ .+ export PATH=.+; \} && if \[ -f /u,
    );
    assert.doesNotMatch(
      buildLaunchCommand(makeVars({ dispatchCmd: '' }), 'claude', 'sonnet', PROMPT),
      /^export /u,
    );
  });

  it('starts a blind trial worker without GitHub credentials after every inherited environment', () => {
    const vars = makeVars({ dispatchCmd: '', machineEnv: { GH_TOKEN: 'pool-token' } });
    for (const runner of ['claude', 'pi', 'codex']) {
      const launch = buildLaunchCommand(vars, runner, null, PROMPT, {
        taskDir: TASK_DIR,
        blindTrialBoundary: {
          capsule: '/slots/.farmslot-blind-evals/s/run-1',
          baseSha: 'a'.repeat(40),
        },
      });
      assert.ok(launch.includes("export FARMSLOT_CI_BASE_REF='" + 'a'.repeat(40) + "'"), runner);
      const boundary = launch.indexOf('/usr/bin/env -i');
      const worker = launch.indexOf(' /bin/sh -c ', boundary);
      assert.doesNotMatch(launch, /sandbox-exec/u, runner);
      assert.ok(launch.indexOf("export GH_TOKEN='pool-token'") < boundary, runner);
      assert.ok(boundary < worker, runner);
      assert.ok(worker < launch.indexOf('cd '), runner);
      assert.match(
        launch,
        /export GH_CONFIG_DIR='\/slots\/.farmslot-blind-evals\/s\/run-1\/boundary\/gh-config'/u,
      );
    }
  });

  it('turns skills off for a blind review trial on fresh launch and reload, and nowhere else', () => {
    const flags = {
      claude: '--disable-slash-commands --setting-sources project',
      codex: 'skills.include_instructions=false',
      pi: '${FARMSLOT_BLIND_NO_SKILLS:+--no-skills}',
    };
    const vars = makeVars({ dispatchCmd: '' });
    const boundary = { capsule: '/synthetic/capsule', baseSha: 'a'.repeat(40) };
    // The boundary quotes the worker's own command again.
    const unquoted = (command: string) => command.replace(/['\\]+/gu, '');
    const commands = (runner: string, blindTrialBoundary?: typeof boundary) =>
      [
        buildLaunchCommand(vars, runner, null, PROMPT, { blindTrialBoundary }),
        buildLaunchCommand(
          makeVars({ dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}' }),
          runner,
          null,
          PROMPT,
          { blindTrialBoundary, claudeUsesDispatchCmd: true },
        ),
        buildRunnerSessionReloadCommand(vars, runner, null, 'sess-1', { blindTrialBoundary }),
      ].map(unquoted);
    for (const [runner, flag] of Object.entries(flags)) {
      for (const command of commands(runner, { ...boundary, ...{ noSkills: true } })) {
        assert.ok(command.includes(flag), `${runner}: ${command}`);
        // Without its settings install, Claude would read the operator's instructions again.
        if (runner === 'claude') assert.ok(!command.includes('continuing without hooks'));
      }
      for (const command of commands(runner)) assert.ok(!command.includes(flag), runner);
      // Pi decides at run time, from a name only a review trial's boundary sets.
      for (const command of commands(runner, boundary))
        assert.ok(
          runner === 'pi'
            ? !command.includes('export FARMSLOT_BLIND_NO_SKILLS')
            : !command.includes(flag),
          runner,
        );
    }
    // Terminal Claude blind workers (fresh, dispatch_cmd, and reload) disallow WebSearch/WebFetch.
    for (const command of commands('claude', boundary)) {
      assert.ok(command.includes('--disallowedTools WebSearch WebFetch'), command);
    }
    for (const command of [
      buildLaunchCommand(vars, 'claude', null, PROMPT, {
        blindTrialBoundary: boundary,
        modelQuestions: 'off',
      }),
      buildRunnerSessionReloadCommand(vars, 'claude', null, 'sess-1', {
        blindTrialBoundary: boundary,
        modelQuestions: 'off',
      }),
    ].map(unquoted)) {
      assert.ok(command.includes('--disallowedTools AskUserQuestion WebSearch WebFetch'), command);
    }
    for (const command of commands('claude')) {
      assert.ok(!command.includes('WebSearch'), command);
      assert.ok(!command.includes('WebFetch'), command);
    }
  });

  it('admits only the selected model provider on blind fresh launch and reload', () => {
    const vars = makeVars({ dispatchCmd: '' });
    const options = {
      taskDir: TASK_DIR,
      blindTrialBoundary: { capsule: '/synthetic/capsule', baseSha: 'a'.repeat(40) },
    };
    for (const model of ['litellm/fixture', 'openai/fixture', 'unknown-provider/fixture']) {
      const expected = model.startsWith('litellm/')
        ? 'LITELLM_API_KEY'
        : model.startsWith('openai/')
          ? 'OPENAI_API_KEY'
          : undefined;
      for (const command of [
        buildLaunchCommand(vars, 'pi', model, PROMPT, options),
        buildRunnerSessionReloadCommand(vars, 'pi', model, 'fixture-session', options),
      ]) {
        const admitted = command.slice(
          command.indexOf('/usr/bin/env -i'),
          command.indexOf(' /bin/sh -c ', command.indexOf('/usr/bin/env -i')),
        );
        if (expected) assert.ok(admitted.includes(expected));
        assert.equal(admitted.includes('ANTHROPIC_API_KEY'), false);
        assert.equal(admitted.includes('GH_REGISTRY_PAT'), false);
        if (expected !== 'OPENAI_API_KEY') assert.equal(admitted.includes('OPENAI_API_KEY'), false);
      }
    }
  });

  it('scopes Pi extension discovery and auth to the selected provider, including configured router ids', () => {
    const capability = getRunnerDefinition('pi').blindModelEnvironment;
    assert.ok(capability);
    const secrets = [
      'FARMSLOT_PI_ROUTER_KEY',
      'LITELLM_API_KEY',
      'OLLAMA_API_KEY',
      'OPENAI_API_KEY',
      'GH_REGISTRY_PAT',
    ];
    for (const routerId of ['localsparks', 'sparks', 'custom-router']) {
      for (const [provider, expected] of [
        [routerId, 'FARMSLOT_PI_ROUTER_KEY'],
        ['router', 'FARMSLOT_PI_ROUTER_KEY'],
        ['litellm', 'LITELLM_API_KEY'],
        ['ollama', 'OLLAMA_API_KEY'],
        ['openai', 'OPENAI_API_KEY'],
        ['unselected-custom', undefined],
      ] as const) {
        const admitted = capability(`${provider}/fixture`, { FARMSLOT_PI_ROUTER_ID: routerId });
        const kind =
          provider === routerId || provider === 'router' ? 'ROUTER' : provider.toUpperCase();
        for (const source of ['ROUTER', 'LITELLM', 'OLLAMA'] as const) {
          const selected = source === kind;
          for (const setting of [
            'CONTEXT',
            'MAX_TOKENS',
            'MAX_IMAGES',
            'REASONING',
            'MODEL_LIMITS',
          ])
            assert.equal(admitted.includes(`FARMSLOT_PI_${source}_${setting}`), selected);
          const endpoint = {
            ROUTER: 'FARMSLOT_PI_ROUTER_URL',
            LITELLM: 'LITELLM_URL',
            OLLAMA: 'FARMSLOT_PI_OLLAMA_URL',
          }[source];
          assert.equal(admitted.includes(endpoint), selected);
        }
        assert.ok(admitted.includes('FARMSLOT_PI_REQUEST_TIMEOUT_MODE'));
        assert.ok(admitted.includes('FARMSLOT_PI_MAX_IMAGES'));
        assert.ok(admitted.includes('FARMSLOT_PI_MAX_IMAGE_BYTES'));
        assert.ok(admitted.includes('FARMSLOT_PI_429_MAX_WAIT_MS'));
        assert.ok(admitted.includes('FARMSLOT_PI_429_BASE_DELAY_MS'));
        assert.ok(admitted.includes('FARMSLOT_PI_429_MAX_DELAY_MS'));
        assert.deepEqual(
          secrets.filter((name) => admitted.includes(name)),
          expected ? [expected] : [],
        );
      }
    }
    assert.equal(
      getRunnerDefinition('opencode')
        .blindModelEnvironment?.('litellm/fixture')
        .includes('FARMSLOT_PI_ROUTER_URL'),
      false,
    );
  });

  it('resumes a blind trial worker session inside the same boundary', () => {
    const vars = makeVars({ dispatchCmd: '', machineEnv: { GH_TOKEN: 'pool-token' } });
    for (const runner of ['claude', 'codex', 'grok']) {
      const reload = buildRunnerSessionReloadCommand(vars, runner, null, 'sess-1', {
        taskDir: TASK_DIR,
        blindTrialBoundary: {
          capsule: '/slots/.farmslot-blind-evals/s/run-1',
          baseSha: 'a'.repeat(40),
        },
      });
      assert.ok(reload.includes("export FARMSLOT_CI_BASE_REF='" + 'a'.repeat(40) + "'"), runner);
      assert.doesNotMatch(reload, /sandbox-exec/u, runner);
      const worker = reload.indexOf(' /bin/sh -c ', reload.indexOf('/usr/bin/env -i'));
      assert.ok(reload.indexOf("export GH_TOKEN='pool-token'") < reload.indexOf('/usr/bin/env -i'));
      assert.ok(reload.indexOf('/usr/bin/env -i') < worker, runner);
      assert.ok(worker < reload.indexOf('sess-1'), runner);
    }
  });

  it('knows which runner tiers apply their own sandbox', () => {
    assert.equal(runnerAppliesOwnSandbox('codex', 'sandboxed'), true);
    assert.equal(runnerAppliesOwnSandbox('codex', 'full-auto'), true);
    assert.equal(runnerAppliesOwnSandbox('codex', 'dangerous'), false);
    assert.equal(runnerAppliesOwnSandbox('cursor'), true);
    assert.equal(runnerAppliesOwnSandbox('cursor', 'dangerous'), false);
    for (const runner of ['claude', 'pi', 'scripted'])
      assert.equal(runnerAppliesOwnSandbox(runner, 'sandboxed'), false, runner);
  });

  it('derives recipe provenance scope from a task file when taskDir is omitted', () => {
    const vars = makeVars({ dispatchCmd: '' });
    const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, {
      taskFile: TASK_FILE,
    });
    assert.match(cmd, /[.]task\/fix\/abc\/inputs\/inherited\/recipe-source[.]json/u);
    assert.match(cmd, /FARMSLOT_RECIPE_SOURCE_TRUST=untrusted/u);
  });

  describe('an autonomous run launches the model without its question tool', () => {
    const QUESTION_SWITCHES =
      /AskUserQuestion|request_user_input|GROK_ASK_USER_QUESTION|OPENCODE_PERMISSION/u;
    const CODEX_SWITCH = `'--config' 'tools\\.experimental_request_user_input=\\{enabled=false\\}'`;
    const cases: Array<[string, string, string, BuildLaunchOptions, RegExp]> = [
      // The variadic flag is followed by an option, so a task file or prompt stays positional.
      [
        'Claude through dispatch_cmd',
        'cd {repo} && {claude_path} {task_file}',
        'claude',
        { claudeUsesDispatchCmd: true, taskFile: TASK_FILE },
        /\/usr\/local\/bin\/claude '--disallowedTools' 'AskUserQuestion' --settings '[^']+' \.task\/fix\/abc\/TASK\.md/u,
      ],
      [
        'Claude inline',
        '',
        'claude',
        { initialPromptOnLaunch: true },
        /\/usr\/local\/bin\/claude '--disallowedTools' 'AskUserQuestion' --settings '[^']+' 'Read TASK\.md and execute\.'/u,
      ],
      [
        'Codex through a runner-aware dispatch_cmd',
        'cd {repo} && {runner_path}',
        'codex',
        {},
        new RegExp(`/usr/local/bin/codex [^&]*${CODEX_SWITCH}`, 'u'),
      ],
      [
        'Codex inline',
        '',
        'codex',
        {},
        new RegExp(`/usr/local/bin/codex [^&]*${CODEX_SWITCH}`, 'u'),
      ],
      [
        'Grok through a runner-aware dispatch_cmd',
        'cd {repo} && {grok_path}',
        'grok',
        {},
        /export GROK_ASK_USER_QUESTION='0'; .*\/usr\/local\/bin\/grok/su,
      ],
      [
        'Grok inline',
        '',
        'grok',
        {},
        /export GROK_ASK_USER_QUESTION='0'; .*\/usr\/local\/bin\/grok/su,
      ],
      [
        'OpenCode',
        'cd {repo} && {opencode_path}',
        'opencode',
        {},
        /export OPENCODE_PERMISSION='\{"question":"deny"\}'; .*\/usr\/local\/bin\/opencode/u,
      ],
    ];
    for (const [name, dispatchCmd, runner, opts, expected] of cases) {
      it(name, () => {
        const vars = makeVars({ dispatchCmd });
        assert.match(
          buildLaunchCommand(vars, runner, null, PROMPT, { ...opts, modelQuestions: 'off' }),
          expected,
        );
        assert.doesNotMatch(
          buildLaunchCommand(vars, runner, null, PROMPT, opts),
          QUESTION_SWITCHES,
        );
      });
    }

    it('leaves Pi, which has no question tool, and Cursor, which has no switch, unchanged', () => {
      const vars = makeVars({ dispatchCmd: '' });
      for (const runner of ['pi', 'cursor'])
        assert.equal(
          buildLaunchCommand(vars, runner, null, PROMPT, { modelQuestions: 'off' }),
          buildLaunchCommand(vars, runner, null, PROMPT),
          runner,
        );
    });

    it('resumes a retained session without the question tool', () => {
      const vars = makeVars({ dispatchCmd: '' });
      for (const [runner, expected] of [
        ['claude', /'--disallowedTools' 'AskUserQuestion' --settings '[^']+' --resume 'sess-1'/u],
        ['codex', new RegExp(` resume [^&]*${CODEX_SWITCH}[^&]* 'sess-1'`, 'u')],
        ['grok', /export GROK_ASK_USER_QUESTION='0'; .*--resume 'sess-1'/su],
      ] as const) {
        const reload = (opts: { modelQuestions?: 'off' }) =>
          buildRunnerSessionReloadCommand(vars, runner, null, 'sess-1', opts);
        assert.match(reload({ modelQuestions: 'off' }), expected, runner);
        assert.doesNotMatch(reload({}), QUESTION_SWITCHES, runner);
      }
    });
  });

  describe('claude runner', () => {
    it('inline-launches with --dangerously-skip-permissions when the full-auto tier is explicit', () => {
      // Intrinsic runner default is sandboxed; pre-refactor dangerous posture
      // is reachable only by opting into a higher tier (project default or
      // dispatch param).
      const vars = makeVars({ dispatchCmd: '' });
      const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, { safetyTier: 'full-auto' });
      assert.match(
        cmd,
        /unset CLAUDECODE && if \[ .+? \]; then unset TMUX; fi && \/usr\/local\/bin\/claude --dangerously-skip-permissions --model sonnet/,
      );
      assert.doesNotMatch(cmd, /--dangerously-bypass-approvals-and-sandbox/);
      assert.match(cmd, /--runner 'claude' --repo '\/tmp\/repo'/);
      assert.doesNotMatch(cmd, /farmslot-observability-hook\.mjs/);
      assert.doesNotMatch(cmd, /base64 --decode/);
      assert.doesNotMatch(cmd, /import fs from/);
    });

    it('inline-launches interactively by default so relaunch paths stay steerable', () => {
      const vars = makeVars({ dispatchCmd: '' });
      const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT);
      assert.doesNotMatch(cmd, /--dangerously-/);
      assert.doesNotMatch(cmd, /--print/);
      assert.doesNotMatch(cmd, /Read TASK/);
      assert.match(cmd, /install-runner-observability\.mjs/);
      assert.match(
        cmd,
        /cd '\/tmp\/repo' && unset CLAUDECODE && if \[ .+? \]; then unset TMUX; fi && \/usr\/local\/bin\/claude --model sonnet --settings '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json'$/,
      );
      assert.match(cmd, /install failed; continuing without hooks/);
      assert.match(cmd, /mkdir -p '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability'/);
      assert.match(
        cmd,
        /printf '\{"promptSuggestionEnabled":false\}\\n' > '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json'/,
      );
    });

    it('routes through expandDispatchCmd when claudeUsesDispatchCmd=true', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {claude_path} --model {model} {task_file}',
      });
      const cmd = buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
        taskFile: TASK_FILE,
        claudeUsesDispatchCmd: true,
      });
      assert.match(cmd, /install-runner-observability\.mjs/);
      assert.match(
        cmd,
        /unset CLAUDECODE && if \[ .+? \]; then unset TMUX; fi && cd \/tmp\/repo && \/usr\/local\/bin\/claude --settings '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json' --model opus \.task\/fix\/abc\/TASK\.md/,
      );
    });

    it('drops a default-socket TMUX but keeps TMUX_PANE on every Claude worker launch path', () => {
      // iTerm's user-level agent hook asks iTerm for the session showing $TMUX's
      // pane and never returns for a detached worker pane.
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {claude_path} --model {model}' });
      const commands = [
        ['inline', buildLaunchCommand(makeVars({ dispatchCmd: '' }), 'claude', 'opus', PROMPT)],
        [
          'dispatch_cmd',
          buildLaunchCommand(vars, 'claude', 'opus', PROMPT, { claudeUsesDispatchCmd: true }),
        ],
        ['reload', buildRunnerSessionReloadCommand(vars, 'claude', 'opus', 'sess-1')],
      ] as const;
      for (const [name, cmd] of commands) {
        assert.ok(cmd.includes(`${CLAUDE_WORKER_ENV_UNSET} && `), name);
        assert.doesNotMatch(cmd, /TMUX_PANE/, name);
      }
      const tmuxTmpdir = mkdtempSync(path.join(os.tmpdir(), 'claude-worker-tmux-'));
      const fallbackSocket = path.join(
        realpathSync(tmuxTmpdir),
        `tmux-${process.getuid?.()}`,
        'default',
      );
      const envAfterUnset = (tmux: string, tmpdir = tmuxTmpdir): string =>
        execFileSync(
          'bash',
          ['-c', `${CLAUDE_WORKER_ENV_UNSET} && printf '%s|%s' "\${TMUX-unset}" "$TMUX_PANE"`],
          {
            env: { PATH: process.env.PATH, TMUX: tmux, TMUX_PANE: '%7', TMUX_TMPDIR: tmpdir },
            encoding: 'utf8',
          },
        );
      try {
        assert.equal(envAfterUnset(`${fallbackSocket},1889,55`), 'unset|%7');
        // tmux falls back to /tmp when TMUX_TMPDIR is missing.
        const tmpSocket = path.join(realpathSync('/tmp'), `tmux-${process.getuid?.()}`, 'default');
        assert.equal(envAfterUnset(`${tmpSocket},1,0`, path.join(tmuxTmpdir, 'gone')), 'unset|%7');
        // An existing non-directory is not skipped by tmux, so TMUX keeps its routing.
        const notDir = path.join(tmuxTmpdir, 'file');
        writeFileSync(notDir, '');
        assert.equal(envAfterUnset(`${tmpSocket},1,0`, notDir), `${tmpSocket},1,0|%7`);
        for (const kept of [
          path.join(path.dirname(fallbackSocket), 'cross-model-demo'),
          '/private/tmp/isolated/default',
        ]) {
          assert.equal(envAfterUnset(`${kept},1889,55`), `${kept},1889,55|%7`);
        }
      } finally {
        rmSync(tmuxTmpdir, { recursive: true, force: true });
      }
    });

    it('preserves selected effort once across the Claude tmux launch paths', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {claude_path} --model {model}' });
      const commands = [
        buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
          effort: 'max',
          claudeUsesDispatchCmd: true,
        }),
        buildLaunchCommand(
          { ...vars, dispatchCmd: vars.dispatchCmd + ' --effort {effort}' },
          'claude',
          'opus',
          PROMPT,
          { effort: 'max', claudeUsesDispatchCmd: true },
        ),
        buildLaunchCommand({ ...vars, dispatchCmd: '' }, 'claude', 'opus', PROMPT, {
          effort: 'max',
        }),
        buildRunnerSessionReloadCommand(vars, 'claude', 'opus', 'fixture-session', {
          effort: 'max',
        }),
        buildInteractiveRefinementRunnerCommand({
          runner: 'claude',
          model: 'opus',
          effort: 'max',
          repo: vars.remoteRepo,
          promptPath: '/tmp/prompt.md',
          binary: vars.claudePath,
        }),
      ];
      for (const command of commands) {
        assert.ok(command);
        assert.match(command, /--effort max(?: |$)/);
        assert.equal(command.match(/--effort/g)?.length, 1);
      }
    });

    for (const effort of [undefined, 'auto']) {
      it(`leaves Claude effort unset across all launch paths for ${effort}`, () => {
        const vars = makeVars({ dispatchCmd: 'cd {repo} && {claude_path} --model {model}' });
        const commands = [
          buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
            effort,
            claudeUsesDispatchCmd: true,
          }),
          buildLaunchCommand(
            { ...vars, dispatchCmd: vars.dispatchCmd + ' --effort {effort}' },
            'claude',
            'opus',
            PROMPT,
            { effort, claudeUsesDispatchCmd: true },
          ),
          buildLaunchCommand({ ...vars, dispatchCmd: '' }, 'claude', 'opus', PROMPT, { effort }),
          buildRunnerSessionReloadCommand(vars, 'claude', 'opus', 'fixture-session', { effort }),
          buildInteractiveRefinementRunnerCommand({
            runner: 'claude',
            model: 'opus',
            effort,
            repo: vars.remoteRepo,
            promptPath: '/tmp/prompt.md',
            binary: vars.claudePath,
          }),
        ];
        for (const command of commands) {
          assert.ok(command);
          assert.doesNotMatch(command, /--effort/);
        }
      });
    }

    it('refuses unsafe Claude effort on reload and refinement', () => {
      const vars = makeVars();
      assert.throws(
        () =>
          buildRunnerSessionReloadCommand(vars, 'claude', 'opus', 'fixture-session', {
            effort: '--help',
          }),
        /runner effort.*cannot be passed/,
      );
      assert.throws(
        () =>
          buildInteractiveRefinementRunnerCommand({
            runner: 'claude',
            model: 'opus',
            effort: '--help',
            repo: vars.remoteRepo,
            promptPath: '/tmp/prompt.md',
            binary: vars.claudePath,
          }),
        /runner effort.*cannot be passed/,
      );
    });

    it('keeps a single --model when the Claude dispatch_cmd omits the placeholder', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {claude_path} {safety_flags}' });
      const cmd = buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
        taskFile: TASK_FILE,
        claudeUsesDispatchCmd: true,
      });
      assert.match(cmd, /--model opus/);
      assert.equal(cmd.match(/--model/g)?.length, 1);
    });

    it('attaches runtime arguments to Claude before trailing shell commands', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {claude_path} --model {model}; echo ready',
      });
      const cmd = buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
        taskFile: TASK_FILE,
        claudeUsesDispatchCmd: true,
      });
      assert.match(
        cmd,
        /\/usr\/local\/bin\/claude --settings '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json' --model opus; echo ready$/,
      );
      assert.doesNotMatch(cmd, /echo ready --settings/);
    });

    it('rejects dispatch templates with no structural runner path', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && claude; echo ready' });
      assert.throws(
        () =>
          buildLaunchCommand(vars, 'claude', 'opus', PROMPT, {
            taskFile: TASK_FILE,
            claudeUsesDispatchCmd: true,
          }),
        /must include \{runner_path\} or \{claude_path\}/,
      );
    });

    it('passes project runtimeDir through to observability install', () => {
      const vars = makeVars({ dispatchCmd: '' });
      const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, {
        runtimeDir: 'temp/recipe/runtime',
      });
      assert.match(cmd, /--runtime-dir 'temp\/recipe\/runtime'/);
      assert.doesNotMatch(cmd, /--runtime-dir '\.agent'/);
      assert.match(
        cmd,
        /--settings '\/tmp\/\.farmslot-runtime\/repo\/temp\/recipe\/runtime\/\.observability\/claude-settings\.json'/,
      );
    });

    it('uses a shell-safe HOME expression for remote observability installs', () => {
      const vars = makeVars({ host: 'remote-mac', remoteRepo: '~/work/repo' });
      const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT);
      assert.match(cmd, /support_dir="\$\{HOME\}\/farmslot-node"/);
      assert.match(cmd, /printf '%s\\n' "\$\{HOME\}\/farmslot-node\/support"\/"\$hash"/);
      assert.match(cmd, /\[ -f "\$support_dir\/scripts\/lib\/provider-accounts\.mjs" \]/);
      assert.equal(cmd.includes('"installer":"scripts/install-runner-observability.mjs"'), true);
      assert.match(cmd, /"\$_fs_node" -e /);
      assert.match(cmd, /--repo "\$\{HOME\}\/work\/repo"/);
      assert.match(cmd, /cd "\$\{HOME\}\/work\/repo" && unset CLAUDECODE/);
      assert.match(
        cmd,
        /--settings "\$\{HOME\}\/work\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json"/,
      );
    });

    it('appends modelFlag when dispatch_cmd lacks {model} placeholder', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {claude_path}',
      });
      const cmd = buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, {
        taskFile: TASK_FILE,
        claudeUsesDispatchCmd: true,
      });
      assert.match(
        cmd,
        /\/usr\/local\/bin\/claude --model sonnet --settings '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/claude-settings\.json'$/,
      );
    });

    it('does not append modelFlag when model is null or "unknown"', () => {
      const vars = makeVars({ dispatchCmd: '' });
      const cmdNull = buildLaunchCommand(vars, 'claude', null, PROMPT);
      const cmdUnknown = buildLaunchCommand(vars, 'claude', 'unknown', PROMPT);
      assert.doesNotMatch(cmdNull, /--model/);
      assert.doesNotMatch(cmdUnknown, /--model/);
    });

    it('throws when claudeUsesDispatchCmd=true but no dispatch_cmd is configured', () => {
      const vars = makeVars({ dispatchCmd: '', machine: 'runner-a' });
      assert.throws(
        () => buildLaunchCommand(vars, 'claude', 'sonnet', PROMPT, { claudeUsesDispatchCmd: true }),
        /No dispatch_cmd in pool config for runner-a/,
      );
    });
  });

  describe('codex runner', () => {
    it('falls back to inline exec-mode launcher when dispatch_cmd is absent', () => {
      // Without an explicit tier, Codex now defaults to sandboxed (ADR-023 §3).
      // The dangerous flag only appears when a project/dispatch explicitly opts in.
      const vars = makeVars({ dispatchCmd: '' });
      const cmd = buildLaunchCommand(vars, 'codex', 'gpt-5', PROMPT, { safetyTier: 'dangerous' });
      assert.match(cmd, /CODEX_HOME='\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home'/);
      assert.match(
        cmd,
        /codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" --dangerously-bypass-approvals-and-sandbox .*--model gpt-5/,
      );
      assert.match(cmd, /--runner 'codex'/);
      assertCodexWorkerDoesNotInjectMcpOverrides(cmd);
      assert.match(cmd, /model_reasoning_effort="high"/);
      assert.match(cmd, /--config 'check_for_update_on_startup=false'/);
      assert.doesNotMatch(cmd, /'Read TASK\.md and execute\.'/);
    });

    it('never lets a pool-dispatched worker check for a Codex update at launch', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}',
        codexPath: '/opt/bin/codex',
      });
      const cmd = buildLaunchCommand(vars, 'codex', 'gpt-5', PROMPT, { safetyTier: 'dangerous' });
      assert.match(cmd, /\/opt\/bin\/codex [^&]*--config 'check_for_update_on_startup=false'/);
      assert.equal(cmd.match(/check_for_update_on_startup/g)?.length, 1);
    });

    it('routes through expandDispatchCmd when dispatch_cmd is runner-aware via {codex_path}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {codex_path} --model {model}',
      });
      const cmd = buildLaunchCommand(vars, 'codex', 'gpt-5', PROMPT);
      // Isolated home only when provisioned; else fall back to global ~/.codex.
      assert.match(
        cmd,
        /if \{ \[ -e '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home\/auth\.json' \] \|\| \[ -e '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home\/\.farmslot-provider-auth' \]; \}; then export CODEX_HOME='\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home';.*else unset CODEX_HOME;.*fi && cd \/tmp\/repo && \/usr\/local\/bin\/codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" .*--model gpt-5/,
      );
      // Must never seed (copy/symlink) into or write config back to the global ~/.codex.
      assert.doesNotMatch(cmd, /ln -sf "\$HOME\/\.codex/);
      assert.doesNotMatch(cmd, /cp "\$HOME\/\.codex/);
      assert.doesNotMatch(cmd, /codex-home\/config\.toml/);
      assert.match(cmd, /--runner 'codex'/);
      assertCodexWorkerDoesNotInjectMcpOverrides(cmd);
      assert.match(cmd, /model_reasoning_effort="high"/);
      assert.doesNotMatch(cmd, /--dangerously-bypass-approvals-and-sandbox/);
      assert.doesNotMatch(cmd, /Read TASK\.md and execute\./);
    });

    it('routes through expandDispatchCmd when dispatch_cmd uses {runner_path}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path}',
      });
      const cmd = buildLaunchCommand(vars, 'codex', 'gpt-5', PROMPT);
      assert.match(
        cmd,
        /then export CODEX_HOME='\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home';.*else unset CODEX_HOME;.*fi && cd \/tmp\/repo && \/usr\/local\/bin\/codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2"/,
      );
      assert.match(cmd, /model_reasoning_effort="high"/);
      // A template without {model} must still carry the operator's selection.
      assert.match(cmd, /--model gpt-5/);
      assert.equal(cmd.match(/--model/g)?.length, 1);
    });

    it('falls back to inline launcher when dispatch_cmd exists but is claude-shaped', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {claude_path}',
      });
      const cmd = buildLaunchCommand(vars, 'codex', 'gpt-5', PROMPT, { safetyTier: 'dangerous' });
      assert.match(cmd, /CODEX_HOME='\/tmp\/\.farmslot-runtime\/repo\/\.agent\/codex-home'/);
      assert.match(
        cmd,
        /codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" --dangerously-bypass-approvals-and-sandbox/,
      );
    });

    it('exposes hook-file observability provider after Phase 1.5', () => {
      assert.equal(getRunnerDefinition('codex').observabilityScope, 'event-driven');
      assert.ok(getRunnerObservability('codex'));
    });
  });

  describe('ADR-032 phase 2 safe-send timeouts', () => {
    it('uses signal timeout for event-driven runners', () => {
      assert.equal(resolveSafeSendTimeoutMs('claude'), RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS);
      assert.equal(resolveSafeSendTimeoutMs('codex'), RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS);
      assert.equal(resolveSafeSendTimeoutMs('grok'), RUNNER_HOOK_SAFE_SEND_TIMEOUT_MS);
    });

    it('uses pane timeout for pane-backed runners', () => {
      assert.equal(resolveSafeSendTimeoutMs('cursor'), RUNNER_PANE_SAFE_SEND_TIMEOUT_MS);
    });
  });

  describe('ADR-032 phase 3 pane retirement (intrinsic, no flag)', () => {
    it('retires the pane for Claude unconditionally (hook-capable, no busy-composer poll)', () => {
      // Phase 3: Claude is event-driven with a hook provider and does not require the
      // busy-composer poll, so its send/idle/pending decisions are hook-only — no flag.
      assert.equal(isRunnerPaneRetired('claude'), true);
    });

    it('keeps Codex on the pane-fallback path (requiresBusyComposerPoll)', () => {
      // Codex is event-driven too, but its TUI buffers input and it must poll the pane before
      // sending (requiresBusyComposerPoll: true), so it is never retired.
      assert.equal(isRunnerPaneRetired('codex'), false);
    });

    it('keeps Grok on the pane fallback while retaining its native signal provider', () => {
      assert.equal(getRunnerDefinition('grok').observabilityScope, 'event-driven');
      assert.equal(getRunnerDefinition('grok').requiresBusyComposerPoll, true);
      assert.ok(getRunnerObservability('grok'));
      assert.equal(isRunnerPaneRetired('grok'), false);
    });

    it('retires PI because hooks are event-driven and the composer is not polled', () => {
      assert.equal(getRunnerDefinition('pi').observabilityScope, 'event-driven');
      const pi = getRunnerObservability('pi');
      const claude = getRunnerObservability('claude');
      assert.equal(pi?.getActivity, claude?.getActivity);
      assert.equal(pi?.getTurnState, claude?.getTurnState);
      assert.equal(pi?.getBackgroundWorkState, undefined);
      assert.equal(typeof claude?.getBackgroundWorkState, 'function');
      assert.equal(isRunnerPaneRetired('pi'), true);
    });

    it('never retires pane-only or observability-less runners', () => {
      assert.equal(isRunnerPaneRetired('cursor'), false);
      assert.equal(isRunnerPaneRetired('opencode'), false);
      assert.equal(isRunnerPaneRetired('none'), false);
    });

    it('null/undefined runner is never retired', () => {
      assert.equal(isRunnerPaneRetired(null), false);
      assert.equal(isRunnerPaneRetired(undefined), false);
    });
  });

  describe('pi runner', () => {
    it('is interactive, event-driven, resumable through its saved-session capability, and accepts any model', () => {
      const def = getRunnerDefinition('pi');
      assert.equal(def.defaultLaunchMode, 'interactive');
      assert.equal(def.observabilityScope, 'event-driven');
      assert.equal(runnerSessionReloadCapability('pi'), 'with-prompt');
      assert.equal(def.retainedSessionHandoff, 'argv-relaunch');
      assert.equal(def.defaultModel, DEFAULT_PI_MODEL);
      assert.equal(runnerDefaultModel('pi'), DEFAULT_PI_MODEL);
      assert.equal(def.acceptsModel('grok-4.6'), true);
      assert.equal(def.acceptsModel('gpt-6-astra'), true);
      assert.equal(def.acceptsEffort?.('grok-4.6', 'low'), true);
      assert.equal(def.acceptsEffort?.('ollama/qwen2.5-coder', 'low'), true);
      assert.equal(def.acceptsEffort?.('xai/grok-4.6', 'off'), true);
      assert.equal(runnerNeedsPostLaunchPrompt('pi'), false);
    });

    it('launches an interactive TUI with the Farmslot extension and no print mode', () => {
      const vars = makeVars({ dispatchCmd: '', slotId: 'runner-local-test-1' });
      const cmd = buildLaunchCommand(vars, 'pi', null, PROMPT);
      assert.match(cmd, /--runner 'pi'/);
      assert.match(cmd, /FARMSLOT_RUNNER=pi/);
      assert.match(
        cmd,
        /-e '\/tmp\/\.farmslot-runtime\/repo\/\.agent\/\.observability\/bin\/pi-farmslot-observability\.ts'/,
      );
      assert.match(cmd, /--thinking high/);
      assert.match(cmd, /--model litellm\/deepseek-v4p1-flash-1214/);
      assert.doesNotMatch(cmd, /(^|[\s])-p([\s]|$)/);
      assert.doesNotMatch(cmd, /--mode json/);
      assert.doesNotMatch(cmd, /Read TASK/);
    });

    it('uses the configured pi_path and selected model', () => {
      const vars = makeVars({ dispatchCmd: '', piPath: '/usr/local/bin/pi' });
      const cmd = buildLaunchCommand(vars, 'pi', 'grok-4.5', PROMPT);
      assert.match(cmd, /\/usr\/local\/bin\/pi --thinking high --approve -e /);
      assert.match(cmd, /--model xai\/grok-4\.5/);
    });

    it('passes OpenAI-compatible router ids through without an xAI prefix', () => {
      const vars = makeVars({ dispatchCmd: '', piPath: '/usr/local/bin/pi' });
      const cmd = buildLaunchCommand(vars, 'pi', 'ollama/qwen2.5-coder', PROMPT, {
        effort: 'low',
      });
      assert.match(cmd, /--thinking low/);
      assert.match(cmd, /FARMSLOT_THINKING='low'/);
      assert.match(cmd, /--model ollama\/qwen2\.5-coder/);
      assert.doesNotMatch(cmd, /xai\/ollama/);
    });
  });

  describe('opencode runner', () => {
    it('requires a runner-aware dispatch_cmd', () => {
      const vars = makeVars({ dispatchCmd: '', machine: 'runner-a' });
      assert.throws(
        () => buildLaunchCommand(vars, 'opencode', null, PROMPT),
        /Runner 'opencode' requires a runner-aware dispatch_cmd on runner-a/,
      );
    });

    it('launches via expandDispatchCmd when dispatch_cmd uses {opencode_path}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {opencode_path}',
      });
      const cmd = buildLaunchCommand(vars, 'opencode', null, PROMPT);
      assert.match(cmd, /unset CLAUDECODE && cd \/tmp\/repo && \/usr\/local\/bin\/opencode/);
    });

    it('launches via expandDispatchCmd when dispatch_cmd uses {runner}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner}',
      });
      const cmd = buildLaunchCommand(vars, 'opencode', null, PROMPT);
      assert.match(cmd, /unset CLAUDECODE && cd \/tmp\/repo && opencode/);
    });
  });

  describe('cursor runner', () => {
    for (const dispatchCmd of ['', 'cd {repo} && {runner_path} {safety_flags}; printf launched']) {
      it(`requires attribution setup before launch with ${dispatchCmd ? 'a pool template' : 'inline argv'}`, () => {
        const command = buildLaunchCommand(makeVars({ dispatchCmd }), 'cursor', null, PROMPT);
        assert.match(command, /install-runner-observability\.mjs.*--runner 'cursor'/);
        assert.match(command, /\) && \{ cd /);
        assert.ok(command.indexOf('--runner') < command.indexOf('Read TASK.md'));
        assert.ok(command.endsWith('; }'));
      });
    }

    it('falls back to bare `cursor-agent` on PATH when no cursor_path is configured', () => {
      const vars = makeVars({ dispatchCmd: '', cursorPath: '' });
      const cmd = buildLaunchCommand(vars, 'cursor', null, PROMPT);
      assert.ok(
        cmd.endsWith(
          `cd '/tmp/repo' && cursor-agent --sandbox enabled --model ${DEFAULT_CURSOR_MODEL} 'Read TASK.md and execute.'; }`,
        ),
      );
    });

    it('falls back to inline Cursor Agent launcher with the shared default model', () => {
      const vars = makeVars({ dispatchCmd: '', cursorPath: '/usr/local/bin/cursor-agent' });
      const cmd = buildLaunchCommand(vars, 'cursor', null, PROMPT);
      assert.ok(
        cmd.endsWith(
          `cd '/tmp/repo' && /usr/local/bin/cursor-agent --sandbox enabled --model ${DEFAULT_CURSOR_MODEL} 'Read TASK.md and execute.'; }`,
        ),
      );
      assert.match(cmd, /Read TASK/);
      assert.doesNotMatch(cmd, /--print/);
      assert.doesNotMatch(cmd, /--trust/);
      assert.doesNotMatch(cmd, /--force/);
      assert.doesNotMatch(cmd, /--dangerously-/);
      assert.doesNotMatch(cmd, /CLAUDECODE/);
    });

    it('uses selected model and configured cursor path for inline launch', () => {
      const vars = makeVars({ dispatchCmd: '', cursorPath: '/opt/cursor/bin/agent' });
      const cmd = buildLaunchCommand(vars, 'cursor', 'sonnet-4', PROMPT, {
        safetyTier: 'full-auto',
      });
      assert.ok(
        cmd.endsWith(
          `cd '/tmp/repo' && /opt/cursor/bin/agent --force --sandbox enabled --model sonnet-4 'Read TASK.md and execute.'; }`,
        ),
      );
      assert.match(cmd, /Read TASK/);
      assert.doesNotMatch(cmd, /--print/);
      assert.doesNotMatch(cmd, /--trust/);
    });

    it('appends the argv prompt when runner-aware dispatch_cmd omits {task_prompt}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}',
      });
      const cmd = buildLaunchCommand(vars, 'cursor', DEFAULT_CURSOR_MODEL, PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(cmd, /cursor-agent/);
      assert.match(cmd, /'Read TASK\.md and execute\.'/);
      assert.doesNotMatch(cmd, /\{task_prompt\}/);
    });

    it('injects a quoted argv prompt for {runner} templates, not after a trailing shell command', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner} {safety_flags}; printf launched',
        cursorPath: '',
      });
      const cmd = buildLaunchCommand(vars, 'cursor', DEFAULT_CURSOR_MODEL, PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(
        cmd,
        new RegExp(
          `cursor --model ${DEFAULT_CURSOR_MODEL} --force --sandbox disabled 'Read TASK\\.md and execute\\.'`,
        ),
      );
      const promptAt = cmd.indexOf("'Read TASK.md and execute.'");
      const printfAt = cmd.indexOf('printf launched');
      assert.ok(promptAt >= 0 && printfAt > promptAt);
    });

    it('injects a quoted argv prompt next to the runner, not after a trailing shell command', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}; printf launched',
      });
      const prompt = "Read TASK.md (bootstrap with mark start). Don't split.";
      const cmd = buildLaunchCommand(vars, 'cursor', DEFAULT_CURSOR_MODEL, prompt, {
        safetyTier: 'dangerous',
      });
      assert.match(cmd, /'Read TASK\.md \(bootstrap with mark start\)\. Don'\\''t split\.'/);
      const promptAt = cmd.indexOf('Read TASK.md (bootstrap with mark start)');
      const printfAt = cmd.indexOf('printf launched');
      assert.notEqual(promptAt, -1);
      assert.notEqual(printfAt, -1);
      assert.ok(promptAt < printfAt);
    });

    it('routes through expandDispatchCmd when dispatch_cmd uses {cursor_path}', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {cursor_path} {safety_flags} --model {model} {task_prompt}',
      });
      const cmd = buildLaunchCommand(vars, 'cursor', DEFAULT_CURSOR_MODEL, PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(
        cmd,
        new RegExp(
          `cd /tmp/repo && /usr/local/bin/cursor-agent --force --sandbox disabled --model ${DEFAULT_CURSOR_MODEL} Read TASK\\.md and execute\\.; \}`,
        ),
      );
      assert.match(cmd, /Read TASK\.md and execute\./);
      assert.doesNotMatch(cmd, /CLAUDECODE/);
    });

    it('carries the selected model when a runner-aware dispatch_cmd omits {model}', () => {
      // Real macpro pool template: runner-aware, no {model} placeholder.
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}' });
      const cmd = buildLaunchCommand(vars, 'cursor', 'gpt-5.6-sol-max', PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(
        cmd,
        /\/usr\/local\/bin\/cursor-agent --model gpt-5\.6-sol-max --force --sandbox disabled /,
      );
      assert.equal(cmd.match(/--model/g)?.length, 1);
    });

    it('carries the selected model when the dispatch_cmd invokes a bare {runner}', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {runner} {safety_flags}' });
      const cmd = buildLaunchCommand(vars, 'cursor', 'gpt-5.6-sol-max', PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(cmd, /cursor --model gpt-5\.6-sol-max --force --sandbox disabled /);
      assert.equal(cmd.match(/--model/g)?.length, 1);
    });

    it('refuses a model value the runner CLI would parse as a flag', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}' });
      // Quoting stops the shell, not argv parsing: `--help` still reaches the
      // CLI as an option. It must be refused before any command is built.
      assert.throws(
        () => buildLaunchCommand(vars, 'cursor', '--help', PROMPT, { safetyTier: 'dangerous' }),
        /model "--help" cannot be passed to a runner CLI/,
      );
      assert.throws(
        () => buildLaunchCommand(vars, 'cursor', '   ', PROMPT, { safetyTier: 'dangerous' }),
        /cannot be passed to a runner CLI/,
      );
      assert.equal(runnerSupportsModel('cursor', '--help'), false);
      assert.equal(runnerSupportsModel('grok', '-m'), false);
      assert.equal(runnerSupportsModel('cursor', 'gpt-5.6-sol-max'), true);
    });

    it('quotes a model value that could otherwise alter the command', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}' });
      const cmd = buildLaunchCommand(vars, 'cursor', 'evil; touch /tmp/pwned', PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.match(cmd, /--model 'evil; touch \/tmp\/pwned'/);
      // The metacharacter is inside the quoted argument, so it is never a
      // second command: nothing follows an unquoted `;` before the flags.
      assert.doesNotMatch(cmd, /--model evil; touch/);
    });

    it('does not duplicate --model when the dispatch_cmd already has the placeholder', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path} {safety_flags} --model {model} {task_prompt}',
      });
      const cmd = buildLaunchCommand(vars, 'cursor', 'gpt-5.6-sol-max', PROMPT, {
        safetyTier: 'dangerous',
      });
      assert.equal(cmd.match(/--model/g)?.length, 1);
      assert.match(cmd, /--model gpt-5\.6-sol-max/);
    });
  });

  describe('grok runner', () => {
    it('falls back to bare `grok` on PATH when no grok_path is configured', () => {
      const vars = makeVars({ dispatchCmd: '', grokPath: '' });
      const cmd = buildLaunchCommand(vars, 'grok', null, PROMPT);
      assert.ok(cmd.startsWith(CLEAR_RECIPE_TRUST_ENV));
      assert.match(cmd, /--runner 'grok' --repo '\/tmp\/repo'/);
      assert.doesNotMatch(cmd, /continuing without hooks/, 'trust seeding is required for Grok');
      assert.match(
        cmd,
        /--slot-id '[^']*'(?:; \})?\) && \{ cd '\/tmp\/repo' && grok --effort xhigh --model grok-4\.7; \}$/,
      );
    });

    it('falls back to inline Grok launcher with grok-4.7 and xhigh effort', () => {
      const vars = makeVars({ dispatchCmd: '', grokPath: '/usr/local/bin/grok' });
      const cmd = buildLaunchCommand(vars, 'grok', null, PROMPT);
      assert.ok(
        cmd.endsWith(`cd '/tmp/repo' && /usr/local/bin/grok --effort xhigh --model grok-4.7; }`),
      );
      assert.doesNotMatch(cmd, /Read TASK/);
      assert.doesNotMatch(cmd, /--single/);
      assert.doesNotMatch(cmd, /--print/);
    });

    it('uses selected model, effort, and configured grok path for inline launch', () => {
      const vars = makeVars({ dispatchCmd: '', grokPath: '/Users/deeeed/.grok/bin/grok' });
      const cmd = buildLaunchCommand(vars, 'grok', 'grok-composer-2.5-fast', PROMPT, {
        effort: 'xhigh',
        safetyTier: 'full-auto',
      });
      assert.ok(
        cmd.endsWith(
          `cd '/tmp/repo' && /Users/deeeed/.grok/bin/grok --permission-mode auto --effort xhigh --model grok-composer-2.5-fast; }`,
        ),
      );
    });

    it('routes through expandDispatchCmd when dispatch_cmd uses {grok_path}', () => {
      const vars = makeVars({
        dispatchCmd:
          'cd {repo} && {grok_path} {safety_flags} --effort {effort} --model {model} {task_prompt}',
      });
      const cmd = buildLaunchCommand(vars, 'grok', DEFAULT_GROK_MODEL, PROMPT, {
        effort: 'high',
        safetyTier: 'dangerous',
      });
      assert.match(
        cmd,
        /cd \/tmp\/repo && \/usr\/local\/bin\/grok --permission-mode bypassPermissions --effort high --model grok-4\.7; \}$/,
      );
      assert.doesNotMatch(cmd, /Read TASK\.md and execute\./);
      assert.doesNotMatch(cmd, /CLAUDECODE/);
    });

    it('refuses an effort value the runner CLI would parse as a flag', () => {
      // A `{effort}` placeholder is filled by the template expander, which never
      // reaches the per-flag helper, so the assertion has to run before it.
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {runner_path} {safety_flags} --effort {effort}',
      });
      assert.throws(
        () =>
          buildLaunchCommand(vars, 'grok', DEFAULT_GROK_MODEL, PROMPT, {
            effort: '--help',
            safetyTier: 'dangerous',
          }),
        /effort "--help" cannot be passed to a runner CLI/,
      );
    });

    it('carries model and effort when a runner-aware dispatch_cmd omits both', () => {
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}' });
      const cmd = buildLaunchCommand(vars, 'grok', 'grok-composer-2.5-fast', PROMPT, {
        effort: 'high',
        safetyTier: 'dangerous',
      });
      assert.match(
        cmd,
        /\/usr\/local\/bin\/grok --effort high --model grok-composer-2\.5-fast --permission-mode bypassPermissions; \}$/,
      );
      assert.equal(cmd.match(/--model/g)?.length, 1);
      assert.equal(cmd.match(/--effort/g)?.length, 1);
    });
  });

  describe('scripted runner', () => {
    it('uses the worker checkout-local CLI and never npx/global farmslot', () => {
      const vars = makeVars({
        dispatchCmd: 'cd {repo} && {claude_path} --model {model}',
        remoteRepo: '/tmp/worker-checkout',
      });
      const cmd = buildLaunchCommand(vars, 'scripted', null, PROMPT, {
        taskDir: TASK_DIR,
        scripted: { mode: 'scenario', scenario: 'success', stepDelayMs: 0 },
      });
      assert.match(
        cmd,
        /cd '\/tmp\/worker-checkout' && FARMSLOT_ROOT="\$PWD" FARMSLOT_ENABLE_SCRIPTED_SCENARIOS=1 node "\$PWD\/packages\/cli\/bin\/farmslot\.mjs" scripted-runner/,
      );
      assert.doesNotMatch(cmd, /FARMSLOT_ROOT='[^']+'/);
      assert.doesNotMatch(cmd, /node '[^']+\/packages\/cli/);
      assert.match(cmd, /--task-dir '\.task\/fix\/abc'/);
      assert.match(cmd, /FARMSLOT_ENABLE_SCRIPTED_SCENARIOS=1/);
      assert.match(cmd, /--mode scenario --scenario success --step-delay-ms 0/);
      assert.doesNotMatch(cmd, /npx farmslot/);
      assert.doesNotMatch(cmd, /(^|\s)farmslot fake-runner/);
    });

    it('uses verified support for product command mode and preserves pool environment', () => {
      const vars = makeVars({
        remoteRepo: '/tmp/product repo',
        machineEnv: { NODE_BIN: '/configured/bin' },
      });
      const cmd = buildLaunchCommand(vars, 'scripted', null, PROMPT, {
        taskDir: TASK_DIR,
        scripted: { mode: 'command', commandRef: 'smoke' },
        scriptedCommand: { command: 'node app.mjs' },
        supportDir: '/tmp/verified support',
      });
      assert.match(cmd, /cd '\/tmp\/product repo'/);
      assert.match(cmd, /'\/tmp\/verified support' scripted-runner/);
      assert.match(cmd, /resolve-farmslot-cli\.sh/);
      assert.match(cmd, /NODE_BIN='\/configured\/bin'/);
      assert.doesNotMatch(cmd, /\$PWD\/packages\/cli/);
      assert.doesNotMatch(cmd, /FARMSLOT_ENABLE_SCRIPTED_SCENARIOS/);
      assert.ok(cmd.includes(CLEAR_RECIPE_TRUST_ENV));
    });

    it('passes only resolved project-owned command config for command mode', () => {
      const vars = makeVars();
      const cmd = buildLaunchCommand(vars, 'scripted', null, PROMPT, {
        taskDir: TASK_DIR,
        scripted: { mode: 'command', commandRef: 'smoke' },
        scriptedCommand: { command: 'yarn test:smoke', timeoutMs: 120000, cwd: 'apps/demo' },
      });
      assert.match(cmd, /--mode command --project 'test-project' --command-ref 'smoke'/);
      assert.doesNotMatch(cmd, /--command /);
      assert.doesNotMatch(cmd, /--cwd /);
      assert.match(cmd, /--timeout-ms 120000/);
    });

    it('throws when taskDir or scripted config is missing', () => {
      const vars = makeVars();
      assert.throws(
        () => buildLaunchCommand(vars, 'scripted', null, PROMPT),
        /Runner 'scripted' requires opts.taskDir/,
      );
      assert.throws(
        () => buildLaunchCommand(vars, 'scripted', null, PROMPT, { taskDir: TASK_DIR }),
        /Runner 'scripted' requires opts.scripted/,
      );
    });
  });

  describe('none runner', () => {
    it('returns empty string (no launch command)', () => {
      const vars = makeVars();
      assert.equal(buildLaunchCommand(vars, 'none', null, PROMPT), '');
    });
  });

  describe('commandIsRunnerAware detection (internal)', () => {
    it('callers do not need to detect runner-awareness themselves — proven by the codex fallback test above', () => {
      // Regression guard: both the runner-aware and non-aware branches are covered by the codex tests.
      // If a caller ever needs to duplicate this detection, that indicates the abstraction has leaked.
      const vars = makeVars({ dispatchCmd: 'cd {repo} && {claude_path}' });
      // With a claude-shaped dispatch_cmd, codex should silently fall back to inline exec —
      // no caller-side detection required. Tier must be explicit for the flag.
      const cmd = buildLaunchCommand(vars, 'codex', null, PROMPT, { safetyTier: 'dangerous' });
      assert.match(cmd, /--dangerously-bypass-approvals-and-sandbox/);
    });
  });
});

describe('buildRunnerSessionReloadCommand', () => {
  it('never checks for a Codex update when a worker session resumes', () => {
    const vars = makeVars({ dispatchCmd: '', codexPath: '/opt/bin/codex' });
    const command = buildRunnerSessionReloadCommand(vars, 'codex', 'gpt-5', 'session');
    assert.equal(command.match(/check_for_update_on_startup=false/g)?.length, 1);
  });

  it('restores task recipe provenance before resuming a persisted runner', () => {
    const vars = makeVars({ dispatchCmd: '', grokPath: '/opt/bin/grok' });
    const cmd = buildRunnerSessionReloadCommand(vars, 'grok', 'grok-code-fast-1', 'session', {
      taskDir: 'temp/tasks/TASK-1',
    });
    assert.match(cmd, /inputs\/inherited\/recipe-source[.]json/);
    assert.match(cmd, /FARMSLOT_RECIPE_SOURCE_TRUST=untrusted/);
    assert.match(cmd, /--runner 'grok'/);
    assert.match(cmd, /grok-code-fast-1 --resume 'session'; \}$/);
  });

  it('builds a Claude resume command with observability and safety flags', () => {
    const vars = makeVars({ dispatchCmd: '', claudePath: '/opt/bin/claude' });
    const cmd = buildRunnerSessionReloadCommand(vars, 'claude', 'sonnet', 'session-123', {
      safetyTier: 'dangerous',
      runtimeDir: 'temp/recipe/runtime',
      initialPrompt: 'Read and execute TASK.md',
    });
    assert.match(cmd, /install-runner-observability\.mjs/);
    assert.match(
      cmd,
      /cd '\/tmp\/repo' && unset CLAUDECODE && if \[ .+? \]; then unset TMUX; fi && \/opt\/bin\/claude --dangerously-skip-permissions --model sonnet --settings '\/tmp\/\.farmslot-runtime\/repo\/temp\/recipe\/runtime\/\.observability\/claude-settings\.json' --resume 'session-123' 'Read and execute TASK.md'$/,
    );
    assert.match(
      cmd,
      /mkdir -p '\/tmp\/\.farmslot-runtime\/repo\/temp\/recipe\/runtime\/\.observability' && printf '\{"promptSuggestionEnabled":false\}\\n' > '\/tmp\/\.farmslot-runtime\/repo\/temp\/recipe\/runtime\/\.observability\/claude-settings\.json'/,
    );
  });

  it('builds a Codex resume command inside the isolated CODEX_HOME', () => {
    const vars = makeVars({ dispatchCmd: '', codexPath: '/opt/bin/codex' });
    const cmd = buildRunnerSessionReloadCommand(vars, 'codex', 'gpt-5', 'codex-session', {
      effort: 'high',
      safetyTier: 'full-auto',
      runtimeDir: 'runtime',
    });
    assert.match(cmd, /install-runner-observability\.mjs/);
    assert.match(cmd, /export CODEX_HOME='\/tmp\/\.farmslot-runtime\/repo\/runtime\/codex-home'/);
    assert.match(
      cmd,
      /\/opt\/bin\/codex "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_1" "\$FARMSLOT_CODEX_PLUGIN_HOOK_ARG_2" resume --sandbox workspace-write --ask-for-approval never --config 'model_reasoning_effort="high"' --config 'check_for_update_on_startup=false' --model gpt-5 --all 'codex-session'$/,
    );
  });

  it('builds a Grok resume command with permission-mode and effort flags', () => {
    const vars = makeVars({ dispatchCmd: '', grokPath: '/opt/bin/grok' });
    const cmd = buildRunnerSessionReloadCommand(vars, 'grok', 'grok-code-fast-1', 'grok-session', {
      effort: 'xhigh',
      safetyTier: 'dangerous',
    });
    assert.ok(cmd.startsWith(CLEAR_RECIPE_TRUST_ENV));
    assert.match(cmd, /--runner 'grok' --repo '\/tmp\/repo'/);
    assert.doesNotMatch(cmd, /continuing without hooks/, 'trust seeding is required for Grok');
    assert.ok(
      cmd.endsWith(
        `cd '/tmp/repo' && /opt/bin/grok --permission-mode bypassPermissions --effort xhigh --model grok-code-fast-1 --resume 'grok-session'; }`,
      ),
    );
  });

  it('rejects runners without persisted-session reload support', () => {
    const vars = makeVars({ dispatchCmd: '' });
    assert.throws(
      () => buildRunnerSessionReloadCommand(vars, 'opencode', 'auto', 'session-123'),
      /does not support persisted session reload/,
    );
  });

  it('declares retained handoff and reload behavior in the runner capability registry', () => {
    assert.equal(getRunnerDefinition('claude').retainedSessionHandoff, 'resume-with-prompt');
    assert.equal(runnerSessionReloadCapability('claude'), 'with-prompt');
    assert.equal(getRunnerDefinition('codex').retainedSessionHandoff, 'resume-with-prompt');
    assert.equal(runnerSessionReloadCapability('codex'), 'with-prompt');
    assert.equal(getRunnerDefinition('cursor').retainedSessionHandoff, 'argv-relaunch');
    assert.equal(runnerSessionReloadCapability('cursor'), 'with-prompt');
  });

  it('builds every declared continuation independently of graceful park support', () => {
    const vars = makeVars({ dispatchCmd: '' });
    for (const [runnerId, definition] of Object.entries(KNOWN_RUNNERS)) {
      if (definition.sessionContinuation.terminal) {
        assert.doesNotThrow(
          () =>
            buildRunnerSessionReloadCommand(vars, runnerId, 'unknown', `${runnerId}-session`, {
              initialPrompt: 'Continue the parked run',
            }),
          `${runnerId} declares reload support but cannot build its reload command`,
        );
      } else {
        assert.equal(
          definition.gracefulExit,
          null,
          `${runnerId} must fail closed for release park`,
        );
        assert.throws(
          () => buildRunnerSessionReloadCommand(vars, runnerId, 'unknown', 'session'),
          /does not support persisted session reload/,
        );
      }
    }
  });

  it('declares the Codex-only graceful-exit paste-burst delay statically', () => {
    assert.deepEqual(getRunnerDefinition('codex').gracefulExit, {
      command: '/exit',
      submitDelayMs: 50,
    });
    assert.deepEqual(getRunnerDefinition('claude').gracefulExit, { command: '/exit' });
    assert.deepEqual(getRunnerDefinition('grok').gracefulExit, { command: '/exit' });
  });
});

describe('runnerPaneComposerDraftState (ADR-032 Phase 3A fail-closed composer read)', () => {
  it('reports empty for a bare prompt, with or without a trailing ctx status', () => {
    assert.equal(runnerPaneComposerDraftState('❯\n', 'claude'), 'empty');
    assert.equal(runnerPaneComposerDraftState('❯ ctx:12%\n', 'claude'), 'empty');
    assert.equal(runnerPaneComposerDraftState('❯ hello ctx:45%\n', 'claude'), 'draft');
  });

  it('treats the dim suggestion as empty for the hook-only pre-send guard', () => {
    const rule = '─'.repeat(40);
    const pane = `${rule}\n❯ \x1b[2mOpen the task PR.\x1b[0m\n${rule}\n  farm status`;
    assert.equal(isRunnerPaneRetired('claude'), true);
    assert.equal(runnerPaneComposerDraftState(pane, 'claude'), 'empty');
    assert.equal(runnerPaneComposerDraftState(pane.replace('\x1b[2m', ''), 'claude'), 'draft');
  });

  it('does NOT misread a draft that begins with a ctx token as empty', () => {
    // Regression (finding #1): the old `^ctx:\\d+%` prefix test treated real draft text starting
    // with `ctx:N%` as an empty composer → a fresh type would concatenate onto it.
    assert.equal(runnerPaneComposerDraftState('❯ ctx:50% is my note\n', 'claude'), 'draft');
  });

  it('reports unknown when no prompt marker is present (fail-closed, never proven empty)', () => {
    // A missing marker is ABSENCE of evidence, not proof of an empty composer — callers must hold.
    assert.equal(
      runnerPaneComposerDraftState('some scrollback with no prompt line\n', 'claude'),
      'unknown',
    );
    assert.equal(runnerPaneComposerDraftState('', 'claude'), 'unknown');
  });

  it('checks the framed Pi editor without using the previous turn as input', () => {
    const rule = '─'.repeat(40);
    const footer = '~/repo\n↑1 ↓1 5.9%/128k (auto) fixture-model\nfs idle';
    assert.equal(
      runnerPaneComposerDraftState(`Error: previous turn\n${rule}\n\n${rule}\n${footer}`, 'pi'),
      'empty',
    );
    const dimRail = '\x1b[2m' + rule;
    const caret = '\x1b[0;7m \x1b[0m';
    assert.equal(
      runnerPaneComposerDraftState(
        `${dimRail}\noutput\n${dimRail}\n\n${rule}\n${caret}\n${dimRail}\n${footer}`,
        'pi',
      ),
      'empty',
    );
    assert.equal(
      runnerPaneComposerDraftState(`${rule}\npending draft\n${rule}\n${footer}`, 'pi'),
      'draft',
    );
    assert.equal(
      runnerPaneComposerDraftState(`${rule}\npending draft\n${rule}\n\n${rule}\n${footer}`, 'pi'),
      'unknown',
    );
    assert.equal(
      runnerPaneComposerDraftState(`${rule}\n\n${rule}\nold scrollback`, 'pi'),
      'unknown',
    );
  });

  it('never uses a previously failed Pi prompt as buffered input', () => {
    const rule = '─'.repeat(40);
    const previous = 'Continue the task';
    const footer = '~/repo\n↑1 ↓1 5.9%/128k (auto) fixture-model';
    const failed = `${previous}\nError: timeout\n${rule}\n\n${rule}\n${footer}`;
    assert.equal(runnerPaneHasBufferedInstruction(failed, previous, 'pi'), false);
    const waiting = `${rule}\n ${previous}\n${rule}\n${footer}`;
    assert.equal(runnerPaneHasBufferedInstruction(waiting, previous, 'pi'), true);
  });

  it('reports draft for a busy/queued composer', () => {
    assert.equal(runnerPaneComposerDraftState('· Composing…\n❯\n', 'claude'), 'draft');
  });
});

describe('session portability', () => {
  it('every registered runner declares it, so nothing inherits an unchecked default', () => {
    // Declared per runner rather than defaulted, because the consequence of
    // guessing is a restore that reloads a worker into a workspace where its
    // conversation does not exist and reports success over a run that lost its
    // whole context.
    for (const [id, definition] of Object.entries(KNOWN_RUNNERS)) {
      assert.ok(
        definition.sessionPortability === 'machine' ||
          definition.sessionPortability === 'workspace',
        `runner '${id}' declares no session portability`,
      );
    }
  });

  it('claude and codex scope their sessions to the workspace they were recorded in', () => {
    // Claude keys its session store by a slug of the cwd; codex indexes its
    // rollouts by cwd. Neither resolves a session from another slot's worktree.
    assert.equal(runnerSessionPortability('claude'), 'workspace');
    assert.equal(runnerSessionPortability('codex'), 'workspace');
  });

  it('fails closed for a runner nothing registered', () => {
    assert.equal(runnerSessionPortability('aider'), 'workspace');
    assert.equal(runnerSessionPortability(null), 'workspace');
    assert.equal(runnerSessionPortability(''), 'workspace');
  });
});

describe('reasoning effort capability', () => {
  it('validates model-specific efforts through the runner registry', () => {
    assert.equal(runnerSupportsEffort('codex', 'gpt-6-astra', 'ultra'), true);
    assert.equal(runnerSupportsEffort('codex', 'gpt-6-luna', 'max'), true);
    assert.equal(runnerSupportsEffort('codex', 'gpt-6-luna', 'ultra'), false);
    assert.equal(runnerSupportsEffort('codex', 'gpt-5.4', 'ultra'), false);
    assert.equal(runnerSupportsEffort('codex', 'gpt-6-astra', '--help'), false);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', 'low'), true);
    assert.equal(runnerSupportsEffort('claude', 'opus', 'medium'), true);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', 'high'), true);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', 'xhigh'), true);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', 'max'), true);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', 'ultra'), false);
    assert.equal(runnerSupportsEffort('claude', 'sonnet', '--help'), false);
    assert.equal(runnerSupportsEffort('claude', 'sonnet'), true);
  });
});
