import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveTransportAndOwnership } from '../runs/store/build-validation.js';

import {
  buildAntigravityLaunch,
  buildInteractiveRefinementRunnerCommand,
  buildLaunchCommand,
  buildRunnerSessionReloadCommand,
  interactiveRunnerExecutable,
  resolveAntigravityBinary,
} from './launch-command.js';
import {
  runnerAppliesOwnSandbox,
  runnerLaunchCommandUsesHeadlessPrint,
  runnerSupportsTmuxNudgesForLaunch,
} from './registry.js';
import { makeVars } from './test-fixtures.js';

test('resolveAntigravityBinary and interactiveRunnerExecutable prefer explicit path, then FARMSLOT_AGY_EXECUTABLE, then agy', (t) => {
  const prev = process.env.FARMSLOT_AGY_EXECUTABLE;
  delete process.env.FARMSLOT_AGY_EXECUTABLE;
  t.after(() => {
    if (prev === undefined) delete process.env.FARMSLOT_AGY_EXECUTABLE;
    else process.env.FARMSLOT_AGY_EXECUTABLE = prev;
  });

  assert.equal(resolveAntigravityBinary(), 'agy');
  assert.equal(resolveAntigravityBinary('  '), 'agy');
  assert.equal(resolveAntigravityBinary('/opt/custom/agy'), '/opt/custom/agy');
  assert.equal(interactiveRunnerExecutable({ runner: 'antigravity' }), 'agy');
  assert.equal(
    interactiveRunnerExecutable({
      runner: 'antigravity',
      machine: { antigravity_path: '/pool/bin/agy' } as never,
    }),
    '/pool/bin/agy',
  );

  process.env.FARMSLOT_AGY_EXECUTABLE = '/env/bin/agy';
  assert.equal(resolveAntigravityBinary(), '/env/bin/agy');
  assert.equal(resolveAntigravityBinary('/opt/custom/agy'), '/opt/custom/agy');
  assert.equal(interactiveRunnerExecutable({ runner: 'antigravity' }), '/env/bin/agy');
});

test('buildLaunchCommand builds interactive agy tmux launches across safety tiers, models, efforts, and dispatch templates', (t) => {
  const prev = process.env.FARMSLOT_AGY_EXECUTABLE;
  delete process.env.FARMSLOT_AGY_EXECUTABLE;
  t.after(() => {
    if (prev === undefined) delete process.env.FARMSLOT_AGY_EXECUTABLE;
    else process.env.FARMSLOT_AGY_EXECUTABLE = prev;
  });

  const vars = makeVars({ dispatchCmd: '', antigravityPath: '' });

  // Default (sandboxed) via agy alias
  const sandboxed = buildLaunchCommand(vars, 'agy', 'gemini-3.8-flash-low', 'Read TASK.md');
  assert.match(
    sandboxed,
    /cd '\/tmp\/repo' && agy --sandbox --model gemini-3\.8-flash-low --prompt-interactive 'Read TASK\.md'/,
  );
  assert.doesNotMatch(sandboxed, /--dangerously-skip-permissions/);
  assert.doesNotMatch(sandboxed, /install-runner-observability/);

  // Full-auto adds --dangerously-skip-permissions while keeping --sandbox and explicit effort
  const fullAuto = buildLaunchCommand(vars, 'antigravity', 'gemini-4-neon', 'Run task', {
    safetyTier: 'full-auto',
    effort: 'high',
  });
  assert.match(
    fullAuto,
    /cd '\/tmp\/repo' && agy --sandbox --dangerously-skip-permissions --model gemini-4-neon --effort high --prompt-interactive 'Run task'/,
  );

  // Dangerous drops --sandbox and omits model when unknown / effort when auto
  const dangerous = buildLaunchCommand(vars, 'antigravity', 'unknown', 'Ship it', {
    safetyTier: 'dangerous',
    effort: 'auto',
  });
  assert.match(
    dangerous,
    /cd '\/tmp\/repo' && agy --dangerously-skip-permissions --prompt-interactive 'Ship it'/,
  );
  assert.doesNotMatch(dangerous, /--sandbox/);
  assert.doesNotMatch(dangerous, /--model/);
  assert.doesNotMatch(dangerous, /--effort/);

  // Empty prompt launches interactive TUI without --prompt-interactive
  const idle = buildLaunchCommand(vars, 'antigravity', 'gemini-3.8-flash-low', '');
  assert.match(idle, /cd '\/tmp\/repo' && agy --sandbox --model gemini-3\.8-flash-low$/);
  assert.doesNotMatch(idle, /--prompt-interactive/);

  // Generic multi-runner dispatch_cmd without {antigravity_path} falls back safely to inline agy launch
  const genericVars = makeVars({
    dispatchCmd: 'cd {repo} && {runner_path} {safety_flags}',
    antigravityPath: '/usr/local/bin/agy',
  });
  const genericLaunch = buildLaunchCommand(
    genericVars,
    'antigravity',
    'gemini-3.8-flash-low',
    'Read TASK.md',
  );
  assert.match(
    genericLaunch,
    /cd '\/tmp\/repo' && \/usr\/local\/bin\/agy --sandbox --model gemini-3\.8-flash-low --prompt-interactive 'Read TASK\.md'/,
  );

  // Explicit {antigravity_path} dispatch_cmd expands cleanly and injects --prompt-interactive when {task_prompt} is omitted
  const explicitVars = makeVars({
    dispatchCmd: 'cd {repo} && {antigravity_path} {safety_flags}',
    antigravityPath: '/opt/agy/bin/agy',
  });
  const explicitLaunch = buildLaunchCommand(
    explicitVars,
    'antigravity',
    'gemini-4-neon-high',
    'Inspect PR',
  );
  assert.match(
    explicitLaunch,
    /cd \/tmp\/repo && \/opt\/agy\/bin\/agy --model gemini-4-neon-high --sandbox --prompt-interactive 'Inspect PR'/,
  );

  // Unsafe argument rejection
  assert.throws(
    () => buildLaunchCommand(vars, 'antigravity', '--help', 'Read TASK.md'),
    /must not start/,
  );
  assert.throws(
    () => buildAntigravityLaunch({ binary: 'agy', repo: '/repo', resumeSessionId: '--latest' }),
    /must not start/,
  );
});

test('buildInteractiveRefinementRunnerCommand and buildRunnerSessionReloadCommand support antigravity with --resume and --prompt-interactive', () => {
  const refinement = buildInteractiveRefinementRunnerCommand({
    runner: 'antigravity',
    binary: '/opt/bin/agy',
    model: 'gemini-4-neon',
    effort: 'high',
    repo: '/repo',
    promptPath: '/tmp/prompt.txt',
    safetyTier: 'full-auto',
    resumeSessionId: 'conv-123',
  });
  assert.equal(
    refinement,
    `'/opt/bin/agy' '--sandbox' '--dangerously-skip-permissions' --model 'gemini-4-neon' --effort high --resume 'conv-123' --prompt-interactive "$(cat '/tmp/prompt.txt')"`,
  );

  const vars = makeVars({ antigravityPath: '/opt/bin/agy' });
  const reloadWithPrompt = buildRunnerSessionReloadCommand(
    vars,
    'antigravity',
    'gemini-4-neon',
    'conv-123',
    {
      safetyTier: 'dangerous',
      effort: 'medium',
      initialPrompt: 'Continue review',
    },
  );
  assert.match(
    reloadWithPrompt,
    /cd '\/tmp\/repo' && \/opt\/bin\/agy --dangerously-skip-permissions --model gemini-4-neon --effort medium --resume 'conv-123' --prompt-interactive 'Continue review'/,
  );
  assert.doesNotMatch(reloadWithPrompt, /install-runner-observability/);

  const reloadIdle = buildRunnerSessionReloadCommand(
    vars,
    'antigravity',
    'gemini-3.8-flash-low',
    'conv-456',
  );
  assert.match(
    reloadIdle,
    /cd '\/tmp\/repo' && \/opt\/bin\/agy --sandbox --model gemini-3\.8-flash-low --resume 'conv-456'$/,
  );
  assert.doesNotMatch(reloadIdle, /--prompt-interactive/);
});

test('antigravity headless print detection, own-sandbox tiers, and transport resolution support both tmux and native', (t) => {
  const prevOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'farm-owner';
  t.after(() => {
    if (prevOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwner;
  });

  // Headless print detection
  const interactiveCmd = "cd '/repo' && agy --sandbox --prompt-interactive 'hello'";
  const shortPrintCmd = "cd '/repo' && agy -p 'hello'";
  const longPrintCmd = "cd '/repo' && /opt/agy-custom --print 'hello'";
  assert.equal(runnerLaunchCommandUsesHeadlessPrint('antigravity', interactiveCmd), false);
  assert.equal(runnerSupportsTmuxNudgesForLaunch('antigravity', interactiveCmd), true);
  assert.equal(runnerLaunchCommandUsesHeadlessPrint('antigravity', shortPrintCmd), true);
  assert.equal(runnerSupportsTmuxNudgesForLaunch('antigravity', shortPrintCmd), false);
  assert.equal(
    runnerLaunchCommandUsesHeadlessPrint('agy', longPrintCmd, {
      antigravityPath: '/opt/agy-custom',
    }),
    true,
  );

  // Own sandbox tiers
  assert.equal(runnerAppliesOwnSandbox('antigravity', 'sandboxed'), true);
  assert.equal(runnerAppliesOwnSandbox('antigravity', 'full-auto'), true);
  assert.equal(runnerAppliesOwnSandbox('antigravity', 'dangerous'), false);

  // resolveTransportAndOwnership allows agy/antigravity on both tmux and native transports
  const tmuxRun = resolveTransportAndOwnership(
    { flowType: 'dev', project: 'demo', ticketOrPr: 'DEMO-1', runner: 'agy', transport: 'tmux' },
    undefined,
  );
  assert.equal(tmuxRun.transport, 'tmux');
  assert.equal(tmuxRun.nativeOwnerPrincipalId, undefined);

  const defaultRun = resolveTransportAndOwnership(
    { flowType: 'dev', project: 'demo', ticketOrPr: 'DEMO-2', runner: 'antigravity' },
    undefined,
  );
  assert.equal(defaultRun.transport, undefined);

  const nativeRun = resolveTransportAndOwnership(
    { flowType: 'dev', project: 'demo', ticketOrPr: 'DEMO-3', runner: 'agy', transport: 'native' },
    undefined,
    { nativeOwnerPrincipalId: 'farm-owner' },
  );
  assert.equal(nativeRun.transport, 'native');
  assert.equal(nativeRun.nativeOwnerPrincipalId, 'farm-owner');
});
