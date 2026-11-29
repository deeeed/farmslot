import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { promisify } from 'node:util';

import type { RunnerSessionUsage } from '@farmslot/protocol';

import { makeRun } from '../run-completion/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

import { recoveredWorkerSessionReceipt, upsertSessionUsage } from './agent-session-rows.js';

await import('./mock-pty.test-support.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'native-archive-usage-'));
const previousRuns = process.env.FARMSLOT_RUNS_DIR;
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
after(async () => {
  if (previousRuns === undefined) delete process.env.FARMSLOT_RUNS_DIR;
  else process.env.FARMSLOT_RUNS_DIR = previousRuns;
  await rm(root, { recursive: true, force: true });
});
const vars = makeVars({
  projectName: '',
  machineEnv: { LITELLM_URL: '', LITELLM_BASE_URL: '', LITELLM_API_KEY: '' },
});
const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: { ...config, loadSlotVars: async () => vars },
});
mock.module('../runners/native/node.js', {
  namedExports: {
    // Substitute only transport. Run the node's production journal resolution and accounting.
    execNativeNodeArgv: async (_owner: string, _node: string, argv: string[]) =>
      promisify(execFile)(process.execPath, [
        ...argv.slice(1, -1),
        path.resolve(import.meta.dirname, '../../../../packages/slot-config/src/session-usage.ts'),
      ]),
  },
});
const { runnerSessionArchiveContextDir } = await import('../runners/session-archive.js');
const { extractRunWorkerSessionUsage, projectArchivedRunnerUsage } =
  await import('./session-usage.js');

for (const journalRetained of [true, false]) {
  test(`pruned native Claude transcript with journal retained=${journalRetained} preserves run attribution and siblings`, async () => {
    const directory = path.join(root, String(journalRetained));
    const stateDirectory = path.join(directory, 'workers/owner/host');
    await mkdir(stateDirectory, { recursive: true });
    await mkdir(path.join(directory, 'sessions'));
    const original = path.join(directory, 'conversation.jsonl');
    const sibling = path.join(directory, 'sibling.jsonl');
    // The node clock is 30s ahead of lifecycle metadata. Include both adjacent runs.
    const assistant = (id: string, timestamp: string, input: number) => ({
      type: 'assistant',
      sessionId: 'conversation',
      timestamp,
      message: { id, model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: 1 } },
    });
    const bytes =
      [
        assistant('prior', '2026-01-02T00:00:29Z', 100),
        assistant('warm', '2026-01-02T00:00:31Z', 20),
        assistant('retry', '2026-01-02T00:00:36Z', 3),
        assistant('next', '2026-01-02T00:00:40Z', 300),
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n';
    await writeFile(original, bytes);
    await writeFile(
      sibling,
      JSON.stringify(assistant('sibling', '2026-01-02T00:00:01Z', 5)) + '\n',
    );
    const run = makeRun({
      id: `archive-${journalRetained}`,
      flowType: 'dev',
      slotId: vars.slotId,
      createdAt: '2026-01-02T00:00:00Z',
      completedAt: '2026-01-02T00:00:10Z',
      metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', runnerSessionPath: original },
    });
    const archiveDir = runnerSessionArchiveContextDir(run.id, 'dev');
    await mkdir(archiveDir, { recursive: true });
    await copyFile(original, path.join(archiveDir, 'transcript.jsonl'));
    await rm(original);
    run.agentContexts = [
      {
        id: 'dev',
        role: 'dev',
        label: 'Development',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        runnerSessionId: 'conversation',
        runnerSessionPath: original,
        status: 'complete',
        startedAt: run.createdAt,
        completedAt: run.completedAt,
        nativeSession: {
          sessionId: 'host',
          ownerPrincipalId: 'owner',
          executionNodeId: vars.machine,
          stateDirectory,
          leaseId: 'warm',
          commandId: 'warm-command',
        },
        runnerSessionArchive: {
          status: 'captured',
          kind: 'jsonl',
          runner: 'claude',
          originalPath: original,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      },
      {
        id: 'review-fix',
        role: 'review-fix',
        label: 'Review fix',
        runId: run.id,
        slotId: vars.slotId,
        runner: 'claude',
        runnerSessionId: 'sibling',
        runnerSessionPath: sibling,
        status: 'complete',
        startedAt: run.createdAt,
      },
    ];
    const first: RunnerSessionUsage = {
      runner: 'claude',
      runnerSessionId: 'conversation',
      runId: run.id,
      scope: 'run-delta',
      source: 'runner-transcript',
      measuredAt: run.completedAt!,
      totalTokens: 21,
      usageLeaseIds: ['warm'],
      pendingUsageLeaseIds: ['retry'],
      nativeSession: run.agentContexts[0].nativeSession,
    };
    run.sessionUsage = [first];
    if (journalRetained)
      await writeFile(
        path.join(directory, 'sessions/host.journal'),
        [
          {
            context: { home: directory, claudeConfigDir: path.join(directory, 'claude') },
            info: {
              id: 'host',
              nativeSessionId: 'conversation',
              runner: 'claude',
              ownerPrincipalId: 'owner',
              executionNodeId: vars.machine,
              cwd: directory,
            },
          },
          {
            commands: [{ commandId: 'warm-command', leaseId: 'warm' }],
            event: {
              type: 'command.submitted',
              commandId: 'warm-command',
              at: '2026-01-02T00:00:30Z',
            },
          },
          {
            commands: [{ commandId: 'retry-command', leaseId: 'retry' }],
            event: {
              type: 'command.submitted',
              commandId: 'retry-command',
              at: '2026-01-02T00:00:35Z',
            },
          },
          {
            commands: [{ commandId: 'next-command', leaseId: 'next' }],
            event: {
              type: 'command.submitted',
              commandId: 'next-command',
              at: '2026-01-02T00:00:40Z',
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n') + '\n',
      );
    const receipts: RunnerSessionUsage[] = [];
    let ledger = run.sessionUsage;
    const usage = await extractRunWorkerSessionUsage(run, vars, (session, receipt) => {
      receipts.push(receipt);
      ledger = upsertSessionUsage(ledger, recoveredWorkerSessionReceipt(run, session, receipt));
    });
    assert.equal(receipts.length, 2, 'Archive recovery must retain sibling captures');
    assert.equal(receipts[1].totalTokens, 6);
    if (journalRetained) {
      assert.equal(usage?.totalTokens, 31, usage?.error);
      assert.equal(receipts[0].totalTokens, 25);
      assert.equal(receipts[0].scope, 'run-delta');
      assert.deepEqual(receipts[0].usageLeaseIds, ['warm', 'retry']);
      assert.equal(ledger[0].totalTokens, 25);
      assert.equal(ledger[0].pendingUsageLeaseIds, undefined);
      const projected = await projectArchivedRunnerUsage(run);
      assert.equal(projected.metrics.sessionTotalTokens, 31);
      assert.equal(projected.metrics.sessionUsageError, undefined);
      await writeFile(path.join(archiveDir, 'transcript.jsonl'), 'corrupt archive');
      const failedReceipts: RunnerSessionUsage[] = [];
      const failed = await extractRunWorkerSessionUsage(run, vars, (_session, receipt) =>
        failedReceipts.push(receipt),
      );
      assert.equal(failed?.source, 'unavailable');
      assert.equal(failedReceipts.length, 2);
      assert.match(failedReceipts[0].error ?? '', /SHA256/);
      assert.equal(failedReceipts[1].totalTokens, 6);
    } else {
      assert.equal(usage?.source, 'unavailable');
      assert.equal(receipts[0].totalTokens, undefined);
      const projected = await projectArchivedRunnerUsage(run);
      assert.equal(
        projected.metrics.sessionTotalTokens,
        undefined,
        'Never fall back to the archive chain total',
      );
      assert.match(projected.metrics.sessionUsageError ?? '', /journal|ENOENT/);
      // No recovered worker sessions, as with a slotless historical native run.
      const slotless = { ...run, slotId: null };
      const unavailable = await projectArchivedRunnerUsage(slotless);
      assert.equal(unavailable.metrics.sessionTotalTokens, undefined);
      assert.match(unavailable.metrics.sessionUsageError ?? '', /[Nn]ative.*boundary/);
    }
  });
}

test('native Antigravity worker usage is measured from the bound journal, then reused once final', async () => {
  const directory = path.join(root, 'antigravity');
  const stateDirectory = path.join(directory, 'workers/owner/agy-host');
  await mkdir(stateDirectory, { recursive: true });
  await mkdir(path.join(directory, 'sessions'));
  const journal = path.join(directory, 'sessions/agy-host.journal');
  const run = makeRun({
    id: 'antigravity-worker',
    flowType: 'dev',
    slotId: vars.slotId,
    createdAt: '2026-01-02T00:00:00Z',
    completedAt: '2026-01-02T01:00:00Z',
    metrics: { nudgeCount: 0, runner: 'antigravity', model: 'gemini-4-neon-high' },
  });
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Development',
      runId: run.id,
      slotId: vars.slotId,
      runner: 'antigravity',
      runnerSessionId: 'agy-conversation',
      status: 'complete',
      startedAt: run.createdAt,
      completedAt: run.completedAt,
      nativeSession: {
        sessionId: 'agy-host',
        ownerPrincipalId: 'owner',
        executionNodeId: vars.machine,
        stateDirectory,
        leaseId: 'agy-lease',
        commandId: 'agy-command',
      },
    },
  ];
  const tokens = {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cachedReadTokens: 2_000_000,
    thoughtTokens: 50_000,
    totalTokens: 3_100_000,
  };
  await writeFile(
    journal,
    [
      {
        context: { home: directory },
        info: {
          id: 'agy-host',
          nativeSessionId: 'agy-conversation',
          runner: 'antigravity',
          ownerPrincipalId: 'owner',
          executionNodeId: vars.machine,
          cwd: directory,
          model: 'gemini-4-neon-high',
        },
      },
      {
        commands: [{ commandId: 'agy-command', leaseId: 'agy-lease' }],
        event: {
          type: 'command.submitted',
          generation: 'g1',
          sequence: 1,
          commandId: 'agy-command',
          at: '2026-01-02T00:00:30Z',
        },
      },
      {
        event: {
          type: 'turn.completed',
          generation: 'g1',
          sequence: 2,
          at: '2026-01-02T00:05:00Z',
          usage: { tokens },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const recorded: RunnerSessionUsage[] = [];
  const usage = await extractRunWorkerSessionUsage(run, vars, (session, receipt) =>
    recorded.push(recoveredWorkerSessionReceipt(run, session, receipt)),
  );
  assert.equal(usage?.error, undefined);
  assert.equal(usage?.totalTokens, 3_100_000);
  assert.equal(usage?.costUsd, 4.8);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].scope, 'run-delta');
  assert.deepEqual(recorded[0].usageLeaseIds, ['agy-lease']);
  assert.equal(recorded[0].usageLeaseIdsVerified, true);

  // The verified receipt is final, so a later family read does not need the journal again.
  const retained = { ...run, sessionUsage: recorded };
  await rm(journal);
  const projected = await projectArchivedRunnerUsage(retained);
  assert.equal(projected.metrics.sessionUsageError, undefined);
  assert.equal(projected.metrics.sessionTotalTokens, 3_100_000);
});
