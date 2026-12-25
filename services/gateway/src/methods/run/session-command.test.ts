import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentContext, Run } from '@farmslot/protocol';

import {
  buildOperatorPasteableCommand,
  buildRunnerSessionReloadCommand,
} from '../../runners/launch-command.js';
import { makeVars } from '../../runners/test-fixtures.js';
import { closedWorkerSource } from '../native-worker-continuation.js';

import { runSessionCommand, type RunSessionCommandDeps } from './session-command.js';
import { makeRun } from './test-fixtures.js';

const SLOT_VARS = makeVars({
  slotId: 'macpro-mm-1',
  machine: 'macpro',
  session: 'mm-1',
  repo: '/Users/example/dev/mm-1',
  remoteRepo: '/Users/example/dev/mm-1',
  dispatchCmd: '',
});

const OWNED_BINDING = {
  ok: true as const,
  binding: {
    runnerSessionId: 'codex-session-123',
    runnerSessionPath: '/Users/example/dev/mm-1/.agent/codex/sessions/codex-session-123.jsonl',
    source: 'filesystem' as const,
    canonicalSessionPath: '/Users/example/dev/mm-1/.agent/codex/sessions/codex-session-123.jsonl',
  },
};

function agentContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    id: 'fix-bug',
    role: 'fix-bug',
    label: 'Worker',
    status: 'working',
    slotId: 'macpro-mm-1',
    runId: 'run-1',
    runner: 'codex',
    model: 'gpt-5.6',
    runnerSessionId: 'codex-session-123',
    runnerSessionPath: '/Users/example/dev/mm-1/.agent/codex/sessions/codex-session-123.jsonl',
    runnerSessionCapturedAt: '2026-09-04T09:00:00.000Z',
    target: { session: 'mm-1', window: 'dev', pane: null, target: 'mm-1:dev' },
    updatedAt: '2026-09-04T09:00:00.000Z',
    ...overrides,
  };
}

function deps(
  run: Run | undefined,
  overrides: Partial<RunSessionCommandDeps> = {},
): RunSessionCommandDeps {
  return {
    getRun: () => run,
    loadSlotVars: async () => SLOT_VARS,
    loadProjectVars: async () => ({ projectJson: {} }) as never,
    resolveProjectRuntimeDir: async () => '.agent',
    buildReloadCommand: buildRunnerSessionReloadCommand,
    resolvePane: async () => ({ paneId: '%12', panePid: '4242' }),
    resolveSession: async () => 'mm-1',
    verifyBinding: async () => OWNED_BINDING,
    rediscoverPane: async () => ({ pane: null, scannedPanes: 0 }),
    // Mirror upsertAgentContext: the guard runs inside the mutation and a
    // false result aborts before any write.
    upsert: async (_runId, _role, _patch, options) => {
      if (options?.guard && !(await options.guard())) return null;
      return null;
    },
    readSlot: async () => ({ current_run_id: 'run-1' }),
    probeRunnerPid: async () => ({ state: 'present', pid: '4243' }),
    ...overrides,
  } as RunSessionCommandDeps;
}

function codexWorkerRun(overrides: Partial<Run> = {}): Run {
  return makeRun({
    id: 'run-1',
    flowType: 'fix-bug',
    slotId: 'macpro-mm-1',
    taskFile: 'tasks/run-1/TASK.md',
    metrics: {
      nudgeCount: 0,
      model: 'gpt-5.6',
      runner: 'codex',
      runnerSessionId: 'codex-session-123',
      runnerSessionPath: '/Users/example/dev/mm-1/.agent/codex/sessions/codex-session-123.jsonl',
    },
    agentContexts: [agentContext()],
    ...overrides,
  });
}

test('run.sessionCommand reopens a codex worker with the isolated CODEX_HOME and resume id', async () => {
  const result = await runSessionCommand({ runId: 'run-1' }, deps(codexWorkerRun()));

  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.runner, 'codex');
  assert.equal(result.model, 'gpt-5.6');
  assert.equal(result.role, 'fix-bug');
  assert.equal(result.sessionId, 'codex-session-123');
  assert.equal(result.slotId, 'macpro-mm-1');
  assert.equal(result.machine, 'macpro');
  assert.equal(result.tmuxTarget, 'mm-1:dev');
  assert.equal(result.capturedAt, '2026-09-04T09:00:00.000Z');
  assert.match(result.reopenCommand, /CODEX_HOME=/);
  assert.match(result.reopenCommand, /resume/);
  assert.match(result.reopenCommand, /codex-session-123/);
  assert.equal(result.attachCommand, "tmux select-window -t 'mm-1:dev' \\; attach -t '=mm-1'");
});

test('run.sessionCommand reports live runner liveness from the process probe, not pane text', async () => {
  const live = await runSessionCommand({ runId: 'run-1' }, deps(codexWorkerRun()));
  assert.equal(live.supported && live.liveness, 'live');

  const dead = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), { probeRunnerPid: async () => ({ state: 'absent' }) }),
  );
  assert.equal(dead.supported && dead.liveness, 'dead');

  const unknown = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      probeRunnerPid: async () => ({
        state: 'unknown',
        code: 'probe-transport',
        reason: 'ssh unreachable',
      }),
    }),
  );
  assert.equal(unknown.supported && unknown.liveness, 'unknown');
  assert.equal(unknown.supported && unknown.livenessReason, 'ssh unreachable');
});

test('run.sessionCommand marks a vanished tmux pane dead without probing for a pid', async () => {
  let probed = false;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      probeRunnerPid: async () => {
        probed = true;
        return { state: 'present', pid: '1' };
      },
    }),
  );

  assert.equal(result.supported && result.liveness, 'dead');
  assert.equal(probed, false);
});

test('run.sessionCommand selects the requested role instead of the primary worker', async () => {
  const run = codexWorkerRun({
    agentContexts: [
      agentContext(),
      agentContext({
        id: 'rev1-ctx',
        role: 'review',
        label: 'Reviewer',
        runner: 'claude',
        model: 'sonnet',
        runnerSessionId: 'claude-session-9',
        runnerSessionPath: '/Users/example/dev/mm-1/.claude/sessions/claude-session-9.jsonl',
        target: { session: 'mm-1', window: 'rev-claude', pane: null, target: 'mm-1:rev-claude' },
      }),
    ],
  });

  const result = await runSessionCommand({ runId: 'run-1', role: 'review' }, deps(run));

  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.role, 'review');
  assert.equal(result.runner, 'claude');
  assert.equal(result.sessionId, 'claude-session-9');
  // The wrapper escapes the payload's own quotes, so assert on the resume flag
  // and the session id rather than a literal quoting shape.
  assert.match(result.reopenCommand, /--resume /);
  assert.match(result.reopenCommand, /claude-session-9/);
});

test('run.sessionCommand returns a typed unsupported reason for a runner with no session reload', async () => {
  const run = codexWorkerRun({
    metrics: { nudgeCount: 0, model: 'auto', runner: 'opencode' },
    agentContexts: [
      agentContext({
        runner: 'opencode',
        model: 'auto',
        runnerSessionId: 'opencode-session-1',
        runnerSessionPath: '/tmp/opencode-session-1.json',
      }),
    ],
  });

  const result = await runSessionCommand({ runId: 'run-1' }, deps(run));

  assert.equal(result.supported, false);
  if (result.supported) return;
  assert.equal(result.reason, 'session-reload-unsupported');
  assert.equal(result.role, 'fix-bug');
  assert.match(result.detail, /opencode/);
  assert.equal('reopenCommand' in result, false);
});

test('run.sessionCommand reports session-not-captured instead of guessing a command', async () => {
  const run = codexWorkerRun({
    metrics: { nudgeCount: 0, model: 'gpt-5.6', runner: 'codex' },
    agentContexts: [agentContext({ runnerSessionId: null, runnerSessionPath: null })],
  });

  const result = await runSessionCommand({ runId: 'run-1' }, deps(run));

  assert.equal(result.supported, false);
  if (result.supported) return;
  assert.equal(result.reason, 'session-not-captured');
});

test('run.sessionCommand reports a missing role context and an unbound slot', async () => {
  const noContext = await runSessionCommand(
    { runId: 'run-1', role: 'ci-fix' },
    deps(codexWorkerRun()),
  );
  assert.equal(noContext.supported, false);
  assert.equal(noContext.supported === false && noContext.reason, 'no-agent-context');

  const unbound = await runSessionCommand(
    { runId: 'run-1' },
    deps(
      codexWorkerRun({
        slotId: null,
        agentContexts: [agentContext({ slotId: '' as unknown as string })],
      }),
    ),
  );
  assert.equal(unbound.supported, false);
  assert.equal(unbound.supported === false && unbound.reason, 'no-slot');
});

test('run.sessionCommand surfaces a missing run instead of returning an empty result', async () => {
  await assert.rejects(
    () => runSessionCommand({ runId: 'missing' }, deps(undefined)),
    /Run not found: missing/,
  );
});

test('a context without a tmux target still gets the slot attach line', async () => {
  const run = codexWorkerRun({
    agentContexts: [agentContext({ target: null })],
  });

  const result = await runSessionCommand({ runId: 'run-1' }, deps(run));

  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.tmuxTarget, null);
  assert.equal(result.attachCommand, "tmux attach -t '=mm-1'");
  assert.equal(result.liveness, 'unknown');
  assert.match(result.livenessReason ?? '', /no tmux target/);
});

function twoReviewerRun(): Run {
  return codexWorkerRun({
    agentContexts: [
      agentContext(),
      agentContext({
        id: 'rev-codex',
        role: 'review',
        label: 'Reviewer 1',
        runnerSessionId: 'reviewer-session-1',
        runnerSessionPath: '/repo/.agent/codex/sessions/reviewer-session-1.jsonl',
        target: { session: 'mm-1', window: 'rev-codex', pane: null, target: 'mm-1:rev-codex' },
        updatedAt: '2026-09-04T09:10:00.000Z',
      }),
      agentContext({
        id: 'rev2-codex',
        role: 'review',
        label: 'Reviewer 2',
        runnerSessionId: 'reviewer-session-2',
        runnerSessionPath: '/repo/.agent/codex/sessions/reviewer-session-2.jsonl',
        target: { session: 'mm-1', window: 'rev2-codex', pane: null, target: 'mm-1:rev2-codex' },
        updatedAt: '2026-09-04T09:20:00.000Z',
      }),
    ],
  });
}

test('contextId resolves each of two same-role reviewers to its own session', async () => {
  const run = twoReviewerRun();

  const first = await runSessionCommand({ runId: 'run-1', contextId: 'rev-codex' }, deps(run));
  const second = await runSessionCommand({ runId: 'run-1', contextId: 'rev2-codex' }, deps(run));

  assert.equal(first.supported, true);
  assert.equal(second.supported, true);
  if (!first.supported || !second.supported) return;
  assert.equal(first.contextId, 'rev-codex');
  assert.equal(first.sessionId, 'reviewer-session-1');
  assert.match(first.reopenCommand, /reviewer-session-1/);
  assert.equal(second.contextId, 'rev2-codex');
  assert.equal(second.sessionId, 'reviewer-session-2');
  assert.match(second.reopenCommand, /reviewer-session-2/);
  assert.notEqual(first.reopenCommand, second.reopenCommand);
});

test('role alone still resolves, and contextId overrides a conflicting role', async () => {
  const run = twoReviewerRun();

  // Role-only picks the newest reviewer — the historical ambiguity.
  const byRole = await runSessionCommand({ runId: 'run-1', role: 'review' }, deps(run));
  assert.equal(byRole.supported && byRole.contextId, 'rev2-codex');

  // An explicit id wins over a role that would have chosen differently.
  const byId = await runSessionCommand(
    { runId: 'run-1', contextId: 'rev-codex', role: 'review' },
    deps(run),
  );
  assert.equal(byId.supported && byId.contextId, 'rev-codex');
  assert.equal(byId.supported && byId.role, 'review');
});

test('an unknown contextId is a typed miss naming the id, not a silent role fallback', async () => {
  const result = await runSessionCommand(
    { runId: 'run-1', contextId: 'rev9-codex' },
    deps(twoReviewerRun()),
  );

  assert.equal(result.supported, false);
  if (result.supported) return;
  assert.equal(result.reason, 'no-agent-context');
  assert.match(result.detail, /rev9-codex/);
});

test('liveness is live only when the pane runner owns this exact session', async () => {
  const owned = await runSessionCommand({ runId: 'run-1' }, deps(codexWorkerRun()));
  assert.equal(owned.supported && owned.liveness, 'live');

  // Same runner type in the pane, but it is running a different session.
  const foreign = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      verifyBinding: async () => ({
        ok: false,
        reason:
          "active runner session id 'other-session' does not match persisted 'codex-session-123'",
      }),
    }),
  );
  assert.equal(foreign.supported && foreign.liveness, 'unknown');
  assert.match((foreign.supported && foreign.livenessReason) || '', /does not match persisted/);
});

test('a pane with no runner process stays dead without consulting the binding', async () => {
  let verified = false;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      probeRunnerPid: async () => ({ state: 'absent' }),
      verifyBinding: async () => {
        verified = true;
        return OWNED_BINDING;
      },
    }),
  );

  assert.equal(result.supported && result.liveness, 'dead');
  assert.equal(verified, false);
});

test('a session reopened in another window is reported live at its new target', async () => {
  const upserts: Array<{ contextId?: string; target?: unknown }> = [];
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      // The recorded role window is gone: dispatch destroys it when the runner exits.
      resolvePane: async () => null,
      rediscoverPane: async () => ({
        pane: {
          paneId: '%42',
          panePid: '5150',
          windowName: 'dev-reopen',
          target: '%42',
          displayTarget: 'mm-1:dev-reopen',
        },
        scannedPanes: 3,
      }),
      upsert: async (_runId, _role, patch) => {
        upserts.push({ contextId: patch.id, target: patch.target });
        return null;
      },
    }),
  );

  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.equal(result.liveness, 'live');
  // The exact pane, not the window: a split window would otherwise route input
  // to a sibling pane.
  assert.equal(result.tmuxTarget, '%42');
  assert.equal(result.paneId, '%42');
  assert.equal(result.rediscoveredTarget, true);
  assert.equal(result.ownership, 'owned');
  // The context is rebound so Command Center and the CLI stop pointing at a
  // window that no longer exists.
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0]?.contextId, 'fix-bug');
  assert.deepEqual(upserts[0]?.target, {
    session: 'mm-1',
    window: 'dev-reopen',
    pane: null,
    paneId: '%42',
    target: '%42',
  });
});

test('a session found nowhere in the slot stays dead and never rebinds the context', async () => {
  let upserted = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => ({
        pane: null,
        scannedPanes: 2,
        reason: 'no pane in tmux session mm-1 runs codex session codex-session-123',
      }),
      upsert: async (_runId, _role, _patch, options) => {
        if (options?.guard && !(await options.guard())) return null;
        upserted += 1;
        return null;
      },
    }),
  );

  assert.equal(result.supported && result.liveness, 'dead');
  assert.match(
    (result.supported && result.livenessReason) || '',
    /no pane in tmux session mm-1 runs codex session/,
  );
  assert.equal(upserted, 0);
});

test('a live recorded pane never triggers a session-wide scan', async () => {
  let scans = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      rediscoverPane: async () => {
        scans += 1;
        return { pane: null, scannedPanes: 0 };
      },
    }),
  );

  assert.equal(result.supported && result.liveness, 'live');
  assert.equal(result.supported && result.tmuxTarget, 'mm-1:dev');
  assert.equal(scans, 0);
});

test("the result carries the runner's declared graceful exit, not a client literal", async () => {
  const codex = await runSessionCommand({ runId: 'run-1' }, deps(codexWorkerRun()));
  assert.equal(codex.supported, true);
  if (!codex.supported) return;
  // Sourced from the runner capability registry so no caller hardcodes `/exit`.
  assert.equal(codex.interrupt?.command, '/exit');
  assert.equal(codex.interrupt?.submitDelayMs, 50);
});

test('each reload-capable runner carries its own registry-declared exit', async () => {
  // Every runner the RPC supports declares a graceful exit today, so the field
  // is always present; it is read from the registry rather than assumed.
  for (const [runner, model, sessionId, sessionPath] of [
    ['claude', 'opus', 'claude-session-1', '/repo/.claude/sessions/claude-session-1.jsonl'],
    [
      'grok',
      'grok-code-fast-1',
      'grok-session-1',
      '/repo/.agent/grok/sessions/grok-session-1.json',
    ],
  ] as const) {
    const run = codexWorkerRun({
      metrics: {
        nudgeCount: 0,
        model,
        runner,
        runnerSessionId: sessionId,
        runnerSessionPath: sessionPath,
      },
      agentContexts: [
        agentContext({ runner, model, runnerSessionId: sessionId, runnerSessionPath: sessionPath }),
      ],
    });

    const result = await runSessionCommand({ runId: 'run-1' }, deps(run));
    assert.equal(result.supported, true, `${runner} must be supported`);
    if (!result.supported) continue;
    assert.equal(result.runner, runner);
    assert.equal(result.interrupt?.command, '/exit', `${runner} exit command`);
  }
});

/**
 * Positions of `!` that an interactive shell would treat as a history
 * expansion. Only single quotes suppress it in both zsh and bash — double
 * quotes do not, in bash.
 */
function unquotedHistoryHazards(command: string): { indexes: number[]; balanced: boolean } {
  const indexes: number[] = [];
  let inSingle = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (!inSingle && ch === '\\') {
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '!') indexes.push(i);
  }
  return { indexes, balanced: !inSingle };
}

test('the scanner catches an unquoted history-expansion hazard', () => {
  // Guard the guard: the raw reload command really does carry the pattern that
  // made an interactive zsh abort the line with `event not found: 0`.
  const raw = `case "$h" in ''|*[!0-9a-f]*) ;; *) ok ;; esac`;
  assert.equal(unquotedHistoryHazards(raw).indexes.length, 1);
  assert.equal(unquotedHistoryHazards("bash -lc 'echo hi'").indexes.length, 0);
  assert.deepEqual(unquotedHistoryHazards(String.raw`bash -lc 'echo can'\''t!'`), {
    indexes: [],
    balanced: true,
  });
});

test('the operator reopen command is one bash -lc invocation with no unquoted !', () => {
  const scanned = unquotedHistoryHazards(
    buildOperatorPasteableCommand(`case "$h" in ''|*[!0-9a-f]*) ;; *) ok ;; esac`),
  );
  assert.deepEqual(scanned.indexes, []);
  assert.equal(scanned.balanced, true);
});

test('run.sessionCommand hands the operator a paste-safe single command', async () => {
  const result = await runSessionCommand({ runId: 'run-1' }, deps(codexWorkerRun()));

  assert.equal(result.supported, true);
  if (!result.supported) return;
  // A pasted command runs in the operator's own interactive shell, where the
  // installer's `*[!0-9a-f]*` pattern would otherwise trigger history expansion.
  const scanned = unquotedHistoryHazards(result.reopenCommand);
  assert.deepEqual(scanned.indexes, [], 'reopen command must have no unquoted !');
  assert.equal(scanned.balanced, true, 'reopen command quotes must balance');
  assert.ok(result.reopenCommand.startsWith("bash -lc '"));
  assert.equal(result.reopenCommand.match(/(^|\s)bash -lc /g)?.length, 1);
  // The payload survives the wrapping.
  assert.match(result.reopenCommand, /codex-session-123/);
  assert.match(result.reopenCommand, /CODEX_HOME=/);
});

test('the tmux launch path keeps the unwrapped command it already delivers', async () => {
  let builtCommand = '';
  await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      buildReloadCommand: ((...args: Parameters<typeof buildRunnerSessionReloadCommand>) => {
        builtCommand = buildRunnerSessionReloadCommand(...args);
        return builtCommand;
      }) as typeof buildRunnerSessionReloadCommand,
    }),
  );

  // Only the operator boundary wraps. Changing the builder would alter the
  // string tmux respawns with on the park/recovery paths.
  assert.equal(builtCommand.startsWith('bash -lc '), false);
});

const REDISCOVERED_PANE = {
  pane: {
    paneId: '%42',
    panePid: '5150',
    windowName: 'dev-reopen',
    target: '%42',
    displayTarget: 'mm-1:dev-reopen',
  },
  scannedPanes: 3,
};

test("a historical run gets the command but never rebinds a successor run's pane", async () => {
  let upserted = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      // A warm handoff moved this slot to a successor run.
      readSlot: async () => ({ current_run_id: 'run-successor' }),
      upsert: async (_runId, _role, _patch, options) => {
        if (options?.guard && !(await options.guard())) return null;
        upserted += 1;
        return null;
      },
    }),
  );

  assert.equal(result.supported, true);
  if (!result.supported) return;
  // The operator still gets a usable answer...
  assert.equal(result.liveness, 'live');
  assert.equal(result.tmuxTarget, '%42');
  assert.ok(result.reopenCommand);
  // ...but the historical run must not be able to steer the live run's pane.
  assert.equal(result.ownership, 'transferred');
  assert.equal(result.ownerRunId, 'run-successor');
  assert.equal(upserted, 0);
});

test('an unprobeable pane leaves liveness unknown rather than declaring the session dead', async () => {
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => ({
        pane: null,
        scannedPanes: 2,
        indeterminate: true as const,
        reason: 'at least one pane in tmux session mm-1 could not be probed',
      }),
    }),
  );

  assert.equal(result.supported, true);
  if (!result.supported) return;
  // A scan that could not read part of the session has not proven absence.
  assert.equal(result.liveness, 'unknown');
  assert.match(result.livenessReason ?? '', /could not be probed/);
});

test('the attach line selects the exact pane, not just its window', async () => {
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
    }),
  );

  assert.equal(result.supported, true);
  if (!result.supported) return;
  // select-window alone lands on the window's ACTIVE pane, which in a split is
  // not necessarily the pane that owns the session.
  assert.equal(
    result.attachCommand,
    "tmux select-window -t '%42' \\; select-pane -t '%42' \\; attach -t '=mm-1'",
  );
});

test('a transfer landing between the ownership check and the write aborts the rebind', async () => {
  // The upsert queue can make a caller wait after its check, so the guard runs
  // INSIDE the mutation. Ownership flips exactly at that moment here.
  let owner = 'run-1';
  let written = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      readSlot: async () => ({ current_run_id: owner }),
      upsert: async (_runId, _role, _patch, options) => {
        // A handoff completes while this mutation waits its turn in the queue.
        owner = 'run-successor';
        if (options?.guard && !(await options.guard())) return null;
        written += 1;
        return null;
      },
    }),
  );

  assert.equal(written, 0, 'a transferred slot must not be written');
  assert.equal(result.supported && result.ownership, 'transferred');
  assert.equal(result.supported && result.ownerRunId, 'run-successor');
});

test('the rebind gates its slot mirror on the same ownership as the write', async () => {
  let mirrorIf: ((slot: Record<string, unknown>) => boolean) | undefined;
  await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      upsert: async (_runId, _role, _patch, options) => {
        mirrorIf = options?.mirrorIf;
        if (options?.guard && !(await options.guard())) return null;
        return null;
      },
    }),
  );

  assert.ok(mirrorIf, 'the rebind must supply a mirror predicate');
  // Mirroring is a second write: it must re-assert ownership in the slot chain.
  assert.equal(mirrorIf({ current_run_id: 'run-1' }), true);
  assert.equal(mirrorIf({ current_run_id: 'run-successor' }), false);
  assert.equal(mirrorIf({}), false);
});

test('the rebind runs through the guard and writes when ownership holds', async () => {
  let guarded = 0;
  let written = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      readSlot: async () => ({ current_run_id: 'run-1' }),
      upsert: async (_runId, _role, _patch, options) => {
        assert.ok(options?.guard, 'the rebind must supply an in-queue guard');
        guarded += 1;
        if (options?.guard && !(await options.guard())) return null;
        written += 1;
        return null;
      },
    }),
  );

  assert.equal(guarded, 1);
  assert.equal(written, 1);
  assert.equal(result.supported && result.ownership, 'owned');
});

test('ownership is re-read immediately before the rebind, not only before the scan', async () => {
  const reads: string[] = [];
  let upserted = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      // Owned when sampled; a handoff lands while the scan runs.
      readSlot: async () => {
        reads.push('read');
        return { current_run_id: reads.length === 1 ? 'run-1' : 'run-successor' };
      },
      upsert: async (_runId, _role, _patch, options) => {
        if (options?.guard && !(await options.guard())) return null;
        upserted += 1;
        return null;
      },
    }),
  );

  assert.equal(reads.length, 2, 'ownership must be re-read inside the mutation');
  assert.equal(result.supported && result.ownership, 'transferred');
  assert.equal(result.supported && result.ownerRunId, 'run-successor');
  assert.equal(upserted, 0);
});

test('an unreadable slot row blocks the rebind instead of failing open', async () => {
  let upserted = 0;
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => REDISCOVERED_PANE,
      readSlot: async () => null,
      upsert: async (_runId, _role, _patch, options) => {
        if (options?.guard && !(await options.guard())) return null;
        upserted += 1;
        return null;
      },
    }),
  );

  assert.equal(result.supported, true);
  if (!result.supported) return;
  // An ownership we could not verify is not a licence to write routing state.
  assert.equal(result.ownership, 'unknown');
  assert.equal(upserted, 0);
  // The operator still gets the command and the proved liveness.
  assert.equal(result.liveness, 'live');
  assert.ok(result.reopenCommand);
});

test('an unreadable pane inventory reports unknown, never dead', async () => {
  const result = await runSessionCommand(
    { runId: 'run-1' },
    deps(codexWorkerRun(), {
      resolvePane: async () => null,
      rediscoverPane: async () => ({
        pane: null,
        scannedPanes: 0,
        indeterminate: true as const,
        reason: 'tmux pane inventory for session mm-1 is unavailable',
      }),
    }),
  );

  assert.equal(result.supported && result.liveness, 'unknown');
  assert.match((result.supported && result.livenessReason) || '', /inventory .* is unavailable/);
});

for (const [runner, flag] of [
  ['cursor', '--resume'],
  ['pi', '--session'],
] as const) {
  test(`run.sessionCommand uses the ${runner} saved-session capability`, async () => {
    const sessionId = `${runner}-saved-session`;
    const run = codexWorkerRun({
      metrics: { nudgeCount: 0, model: 'auto', runner },
      agentContexts: [
        agentContext({
          runner,
          model: 'auto',
          runnerSessionId: sessionId,
          runnerSessionPath: `/owned/${sessionId}.jsonl`,
        }),
      ],
    });
    const result = await runSessionCommand({ runId: run.id }, deps(run));
    assert.equal(result.supported, true);
    if (!result.supported) return;
    assert.equal(result.runner, runner);
    assert.equal(result.sessionId, sessionId);
    assert(result.reopenCommand.includes(flag));
    assert(result.reopenCommand.includes(sessionId));
  });
}

// Run bdcbd42f: the reopen command pi was handed `--session
// '2026-11-18T03-34-24-255Z_01a1ecb8-…'`, the session FILE STEM. pi's
// `--session` takes `<path|id>`, so it answered "No session found matching …"
// and exited; tmux then tore the session down within seconds and the worker
// looked unrecoverable. The saved .jsonl path is already on the binding, and
// substituting it resumes first try. The older assertion only checked that the
// id appeared somewhere in the command, which a stem satisfies.
test('run.sessionCommand resumes a pi worker by its saved session path', async () => {
  const stem = '2026-11-18T03-34-24-255Z_01a1ecb8-4efe-75e4-816f-b3d37c109b81';
  const sessionPath = `/Users/deeeed/.pi/agent/sessions/--Users-deeeed-dev-metamask-core-4--/${stem}.jsonl`;
  const run = codexWorkerRun({
    metrics: { nudgeCount: 0, model: 'auto', runner: 'pi' },
    agentContexts: [
      agentContext({
        runner: 'pi',
        model: 'auto',
        runnerSessionId: stem,
        runnerSessionPath: sessionPath,
      }),
    ],
  });
  const result = await runSessionCommand({ runId: run.id }, deps(run));
  assert.equal(result.supported, true);
  if (!result.supported) return;
  assert.match(result.reopenCommand, /--session /);
  assert.ok(
    result.reopenCommand.includes(sessionPath),
    `pi must be resumed by its saved session file: ${result.reopenCommand.slice(-200)}`,
  );
  assert.equal(
    new RegExp(`--session\\s+'?${stem}'?(\\s|$)`).test(result.reopenCommand),
    false,
    'a bare session stem is not a path or an id, so pi cannot resolve it',
  );
});

// Codex r1 on #2347 asked for a refusal when a pi context kept an id but no
// path: handed the id, pi opens a *new* conversation at that name and every
// liveness check then calls it restored. The binding resolver already refuses
// that shape before any command is built, so this pins the existing behaviour
// rather than adding a second check behind it.
test('run.sessionCommand refuses to reopen a pi session with no saved file', async () => {
  const run = codexWorkerRun({
    metrics: { nudgeCount: 0, model: 'auto', runner: 'pi' },
    agentContexts: [
      agentContext({
        runner: 'pi',
        model: 'auto',
        runnerSessionId: '2026-11-18T03-34-24-255Z_01a1ecb8',
        runnerSessionPath: undefined,
      }),
    ],
  });
  const result = await runSessionCommand({ runId: run.id }, deps(run));
  assert.equal(result.supported, false);
  if (result.supported) return;
  assert.equal(result.reason, 'session-not-captured');
  assert.match(
    result.detail ?? '',
    /incomplete retained session metadata/,
    'the refusal must name the incomplete binding, not emit a command pi cannot use',
  );
});

// Codex r2 on #2347: the reopen command is pasted by hand, possibly long after
// it was built. Handed a path whose transcript has since been moved, pi opens a
// *new* conversation there, the pane is live, and the operator believes the
// session was restored. The command now proves the file is there when it runs.
test('the pi reopen command checks its saved session file before resuming', async () => {
  const sessionPath = '/Users/deeeed/.pi/agent/sessions/x/2026-11-18T03-34-24-255Z_01a1ecb8.jsonl';
  const run = codexWorkerRun({
    metrics: { nudgeCount: 0, model: 'auto', runner: 'pi' },
    agentContexts: [
      agentContext({
        runner: 'pi',
        model: 'auto',
        runnerSessionId: '2026-11-18T03-34-24-255Z_01a1ecb8',
        runnerSessionPath: sessionPath,
      }),
    ],
  });
  const result = await runSessionCommand({ runId: run.id }, deps(run));
  assert.equal(result.supported, true);
  if (!result.supported) return;
  const guardAt = result.reopenCommand.indexOf('test -r');
  const resumeAt = result.reopenCommand.indexOf('--session');
  assert.ok(guardAt >= 0, `the command must check the transcript: ${result.reopenCommand}`);
  assert.ok(
    resumeAt > guardAt,
    'the check has to come before the resume, or the new conversation is already open',
  );
  assert.match(
    result.reopenCommand,
    /missing, unreadable or empty/,
    'and say why it refused, since an operator reads this output',
  );
});

function nativeWorkerRun(
  runner = 'codex',
  options: Partial<NonNullable<AgentContext['nativeSession']>> = {},
): Run {
  const nativeSession = {
    sessionId: 'worker',
    generation: 'gen',
    leaseId: 'lease',
    commandId: 'prompt',
    executionNodeId: 'local',
    ownerPrincipalId: 'owner',
    closedAt: 'done',
    stateDirectory: '/state/worker',
    ...options,
  };
  const context = agentContext({ runner, runnerSessionPath: null, nativeSession, target: null });
  return {
    ...codexWorkerRun({ agentContexts: [context] }),
    transport: 'native',
    nativeOwnerPrincipalId: 'owner',
    status: 'done',
  };
}

test('a named native profile requires Continue in Chat instead of an ambient reopen', async () => {
  const profile = {
    runner: 'codex',
    executionNodeId: 'local',
    profileId: 'work',
    accountContextId: 'account',
  };
  const run = nativeWorkerRun(profile.runner, { profile });
  const result = await runSessionCommand({ runId: run.id }, deps(run));
  assert.ok(!result.supported);
  assert.match(result.detail, /Continue in Chat/);
  assert.match(result.detail, /administrator access/);
  assert.match(result.detail, /closed worker on a completed native run/);
});

test('a live native worker cannot be reopened by ID', async () => {
  const run = nativeWorkerRun('codex', { closedAt: undefined });
  run.status = 'monitoring';
  assert.equal((await runSessionCommand({ runId: run.id }, deps(run))).supported, false);
});

test('only verified native ID-based sessions reopen without paths or a tmux target', async () => {
  for (const runner of ['claude', 'codex', 'pi']) {
    const run = nativeWorkerRun(runner);
    assert.equal(closedWorkerSource(run, {}).sessionId, 'worker');
    assert.throws(() => closedWorkerSource({ ...run, status: 'monitoring' }, {}), /completed run/);
    assert.throws(() => closedWorkerSource(run, { generation: 'stale' }), /closed native worker/);
    const result = await runSessionCommand({ runId: run.id }, deps(run));
    assert.equal(result.supported, runner !== 'pi');
    if (result.supported) {
      assert.equal(result.sessionPath, null);
      assert.equal(result.attachCommand, null);
      assert.ok(result.reopenCommand.includes(result.sessionId));
      if (runner === 'codex') assert.ok(result.reopenCommand.includes('/state/worker/codex-home'));
    }
    for (const invalid of [
      { ...run, transport: 'tmux' as const },
      { ...run, nativeOwnerPrincipalId: 'other' },
    ]) {
      assert.equal((await runSessionCommand({ runId: run.id }, deps(invalid))).supported, false);
    }
  }
});
