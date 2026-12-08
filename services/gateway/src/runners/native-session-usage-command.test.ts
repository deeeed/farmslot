import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { runSessionUsage } from '@farmslot/slot-config';

import { parseSessionUsageOutput } from '../runtime/session-usage-result.js';

import {
  forcedSessionUsageArgv,
  nativeSessionUsageArgv,
  type NativeSessionUsageRequest,
  resolveLocalSessionUsageModulePath,
} from './native-session-usage-command.js';

const execute = promisify(execFile);
const modulePath = fileURLToPath(
  new URL('../../../../packages/slot-config/src/session-usage.ts', import.meta.url),
);

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-review-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'worktree');
  const claude = path.join(root, 'profile-claude');
  const codex = path.join(root, 'native/workers/owner/host-session/codex-home');
  const native = path.join(root, 'native');
  const state = path.join(native, 'workers/owner/host-session');
  for (const directory of [cwd, claude, codex, state, path.join(native, 'sessions')])
    await mkdir(directory, { recursive: true });
  const request = (runner: string): NativeSessionUsageRequest => ({
    key: runner,
    runner,
    provider: runner + '-jsonl',
    runnerSessionId: 'conversation-' + runner,
    slotId: 'proof-slot',
    cwd,
    nativeSession: {
      sessionId: 'host-session',
      ownerPrincipalId: 'owner',
      executionNodeId: 'proof-node',
      stateDirectory: state,
    },
  });
  const journal = async (runner: string, owner = 'owner') =>
    writeFile(
      path.join(native, 'sessions/host-session.journal'),
      JSON.stringify({
        context: {
          home: root,
          claudeConfigDir: claude,
          codexHome: runner === 'codex' ? '' : codex,
        },
        info: {
          id: 'host-session',
          nativeSessionId: 'conversation-' + runner,
          runner,
          ownerPrincipalId: owner,
          executionNodeId: 'proof-node',
          cwd,
        },
      }) + '\n',
    );
  const run = async (requests: NativeSessionUsageRequest[]) => {
    const argv = nativeSessionUsageArgv(requests, modulePath);
    const result = await execute(process.execPath, argv.slice(1), {
      encoding: 'utf8',
      maxBuffer: 128 * 1024,
      env: { ...process.env, HOME: root, CODEX_HOME: '', FORCE_COLOR: '0' },
    });
    const rows: unknown = JSON.parse(result.stdout);
    assert(Array.isArray(rows));
    return rows.map((row: unknown) => {
      assert(row && typeof row === 'object');
      return row;
    });
  };
  return { root, cwd, claude, codex, request, journal, run };
}

test('exact native profile/session accounting reuses worker totals for both runners and warm reads', async (t) => {
  const f = await fixture(t);
  for (const runner of ['claude', 'codex']) {
    const request = f.request(runner);
    await f.journal(runner);
    let transcript: string;
    let records: object[];
    if (runner === 'claude') {
      transcript = path.join(
        f.claude,
        'projects',
        f.cwd.replace(/[^a-zA-Z0-9]/g, '-'),
        request.runnerSessionId + '.jsonl',
      );
      records = [
        {
          type: 'assistant',
          sessionId: request.runnerSessionId,
          message: {
            id: 'one',
            model: 'claude-opus-5-5',
            usage: {
              input_tokens: 100,
              output_tokens: 200,
              cache_creation_input_tokens: 30,
              cache_read_input_tokens: 400,
            },
          },
        },
      ];
    } else {
      transcript = path.join(f.codex, 'sessions/2026/11/05/record.jsonl');
      records = [
        { type: 'session_meta', payload: { id: request.runnerSessionId, cwd: f.cwd } },
        { type: 'turn_context', payload: { model: 'gpt-6-sol' } },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 100,
                output_tokens: 200,
                cached_input_tokens: 30,
                total_tokens: 300,
              },
            },
          },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 150,
                output_tokens: 250,
                cached_input_tokens: 40,
                total_tokens: 400,
              },
            },
          },
        },
      ];
      const database = new DatabaseSync(path.join(f.codex, 'state_5.sqlite'));
      database.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT)');
      database
        .prepare('INSERT INTO threads VALUES (?, ?, ?)')
        .run(request.runnerSessionId, transcript, f.cwd);
      database.close();
    }
    await mkdir(path.dirname(transcript), { recursive: true });
    const bytes = records.map((row) => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(transcript, bytes);
    const expected = await runSessionUsage({
      repo: f.cwd,
      slotId: request.slotId,
      action: 'total',
      forcedPath: transcript,
      forcedRunner: runner,
    });
    const rows = await f.run([request, { ...request, key: 'warm' }]);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert('output' in row && typeof row.output === 'string');
      assert.equal(row.output, expected);
      assert('sessionPath' in row);
      assert.equal(row.sessionPath, await realpath(transcript));
    }
    if (runner === 'codex') assert.match(expected, /total_tokens=400/);
    assert.equal(
      await readFile(transcript, 'utf8'),
      bytes,
      'Accounting never edits learning records',
    );
  }
});

test('foreign native owner and mismatched transcript ids remain unavailable', async (t) => {
  const f = await fixture(t);
  await f.journal('claude', 'foreign-owner');
  const rows = await f.run([f.request('claude')]);
  assert('error' in rows[0]);
  assert.match(String(rows[0].error), /owner\/node/);
  assert(!('output' in rows[0]));
  await f.journal('claude');
  const file = path.join(
    f.claude,
    'projects',
    f.cwd.replace(/[^a-zA-Z0-9]/g, '-'),
    'conversation-claude.jsonl',
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ type: 'assistant', sessionId: 'other-conversation' }) + '\n',
  );
  const mismatch = await f.run([f.request('claude')]);
  assert('error' in mismatch[0]);
  assert.match(String(mismatch[0].error), /identity mismatch/);
  assert(!('output' in mismatch[0]));
});

test('native Pi accounting uses supplied worker prices rather than the node process environment', async (t) => {
  const f = await fixture(t);
  const request: NativeSessionUsageRequest = {
    ...f.request('pi'),
    liteLlmPrices: [['fixture-priced', { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }]],
  };
  const transcript = path.join(f.root, 'pi.jsonl');
  request.sessionPath = transcript;
  request.nativeSession = undefined;
  await writeFile(
    transcript,
    [
      { type: 'session', id: request.runnerSessionId },
      {
        type: 'message',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'fixture-priced',
          usage: { input: 4, output: 4, cacheRead: 38195, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const [row] = await f.run([request]);
  assert.ok('output' in row && typeof row.output === 'string');
  assert.match(row.output, /cost_usd=0\.0076870000/);
});

test('native resumed receipts count only first-seen messages in each run window', async (t) => {
  const f = await fixture(t);
  const request = f.request('claude');
  const transcript = path.join(f.root, 'resumed.jsonl');
  const assistant = (id: string, timestamp: string, input: number, output: number) => ({
    type: 'assistant',
    sessionId: request.runnerSessionId,
    timestamp,
    message: {
      id,
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: input * 2,
        cache_read_input_tokens: input * 10,
      },
    },
  });
  const cold = assistant('cold', '2026-01-01T00:01:00Z', 100, 200);
  const warm = assistant('warm', '2026-01-02T00:01:00Z', 20, 30);
  const retry = assistant('retry', '2026-01-02T00:02:00Z', 5, 7);
  const next = assistant('next', '2026-01-03T00:01:00Z', 3, 4);
  await writeFile(
    transcript,
    [
      cold,
      cold,
      { ...cold, timestamp: warm.timestamp },
      { ...warm, message: { ...warm.message, usage: {} } },
      warm,
      warm,
      { type: 'system', subtype: 'compact_boundary', timestamp: retry.timestamp },
      retry,
      retry,
      next,
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  request.sessionPath = transcript;
  const rows = await f.run([
    { ...request, key: 'cold' },
    Object.assign(
      { ...request, key: 'warm' },
      {
        usageWindow: {
          startedAt: '2026-01-02T00:00:00Z',
          completedAt: '2026-01-02T01:00:00Z',
        },
      },
    ),
    Object.assign(
      { ...request, key: 'next' },
      { usageWindow: { startedAt: '2026-01-03T00:00:00Z' } },
    ),
  ]);
  assert('output' in rows[0] && typeof rows[0].output === 'string');
  assert.match(rows[0].output, /input_tokens=128\n/);
  assert('output' in rows[1] && typeof rows[1].output === 'string');
  assert.match(rows[1].output, /turns=2\n/);
  assert.match(
    rows[1].output,
    /input_tokens=25\noutput_tokens=37\ncache_creation=50\ncache_read=250\n/,
  );
  assert.match(rows[1].output, /cost_usd=0.0011900000/);
  assert('output' in rows[2] && typeof rows[2].output === 'string');
  assert.match(rows[2].output, /input_tokens=3\noutput_tokens=4\n/);
});

test('native accounting refuses an older installed module that ignores run windows', async (t) => {
  const f = await fixture(t);
  const transcript = path.join(f.root, 'session.jsonl');
  const legacyModule = path.join(f.root, 'legacy.mjs');
  const request = f.request('claude');
  request.sessionPath = transcript;
  request.usageWindow = { startedAt: '2026-01-02T00:00:00Z' };
  await writeFile(transcript, JSON.stringify({ sessionId: request.runnerSessionId }) + '\n');
  await writeFile(
    legacyModule,
    'export async function runSessionUsage() { return "total_tokens=999\\n"; }',
  );
  const argv = nativeSessionUsageArgv([request], legacyModule);
  const result = await execute(process.execPath, argv.slice(1));
  assert.match(result.stdout, /did not apply the requested run usage window/);
  assert(!result.stdout.includes('total_tokens=999'));
});

for (const runner of ['claude', 'codex', 'pi'])
  for (const skew of [-30_000, 30_000]) {
    test(`native ${runner} accounting uses node journal boundaries with clock skew ${skew}ms`, async (t) => {
      const f = await fixture(t);
      await f.journal(runner);
      const request = f.request(runner);
      const journal = path.join(f.root, 'native/sessions/host-session.journal');
      const nodeStart = Date.parse('2026-01-02T00:00:00Z') + skew;
      const at = (offset: number) => new Date(nodeStart + offset).toISOString();
      await writeFile(
        journal,
        (await readFile(journal, 'utf8')) +
          [
            {
              commands: [{ commandId: 'warm-command', leaseId: 'warm' }],
              event: { type: 'command.submitted', commandId: 'warm-command', at: at(0) },
            },
            {
              commands: [{ commandId: 'next-command', leaseId: 'next' }],
              event: { type: 'command.submitted', commandId: 'next-command', at: at(10_000) },
            },
          ]
            .map((row) => JSON.stringify(row))
            .join('\n') +
          '\n',
      );
      const message = (id: string, offset: number, input: number) =>
        runner === 'codex'
          ? {
              type: 'event_msg',
              timestamp: at(offset),
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: input,
                    output_tokens: input === 100 ? 1 : input === 120 ? 2 : 3,
                    total_tokens: input + (input === 100 ? 1 : input === 120 ? 2 : 3),
                  },
                },
              },
            }
          : runner === 'pi'
            ? {
                type: 'message',
                id,
                timestamp: at(offset),
                message: {
                  role: 'assistant',
                  model: 'fixture',
                  usage: { input, output: 1, cost: { total: 0.1 } },
                },
              }
            : {
                type: 'assistant',
                sessionId: request.runnerSessionId,
                timestamp: at(offset),
                message: {
                  id,
                  model: 'claude-opus-5-5',
                  usage: { input_tokens: input, output_tokens: 1 },
                },
              };
      request.sessionPath = path.join(f.root, 'skew.jsonl');
      await writeFile(
        request.sessionPath,
        [
          ...(runner === 'codex'
            ? [{ type: 'session_meta', payload: { id: request.runnerSessionId } }]
            : runner === 'pi'
              ? [{ type: 'session', id: request.runnerSessionId }]
              : []),
          message('prior', -1, 100),
          message('warm', 1, runner === 'codex' ? 120 : 20),
          message('final', 9999, runner === 'codex' ? 125 : 5),
          message('next', 10000, 300),
        ]
          .map((row) => JSON.stringify(row))
          .join('\n') + '\n',
      );
      request.usageWindow = {
        startedAt: '2026-01-02T00:00:00Z',
        completedAt: '2026-01-02T00:00:10Z',
        nativeLeaseIds: ['warm'],
      };
      const [row] = await f.run([request]);
      assert.ok('output' in row && typeof row.output === 'string', JSON.stringify(row));
      assert.match(row.output, /input_tokens=25\noutput_tokens=2\n/);
      request.usageWindow.nativeLeaseIds = ['unknown-lease'];
      const [missing] = await f.run([request]);
      assert.ok('error' in missing);
      assert.match(String(missing.error), /no submitted command/);
    });
  }

test('bounded remote receipts keep Perps rows or return the complete parent receipt', async (t) => {
  const f = await fixture(t);
  const budget = 64 * 1024;
  const at = (second: number) => new Date(Date.UTC(2026, 10, 19, 0, 0, second)).toISOString();
  const children = Array.from({ length: 41 }, (_, index) => ({
    stepNumber: index < 28 ? 1 : 2,
    label: `${index < 28 ? 'perps-shared' : 'perps-core'} rule ${index + 1}`,
    checkedAt: at(index + 1),
  }));
  const parents = [
    { stepNumber: 1, label: 'Shared review', checkedAt: at(28) },
    { stepNumber: 2, label: 'Core review', checkedAt: at(41) },
  ];
  const largeMix = Array.from(
    { length: 30 },
    (_, index) => `mcp__review_workspace__inspect_checklist_rule_result_${index + 1}`,
  );
  const sessionPath = path.join(f.root, 'receipt.jsonl');
  const writeReceipt = async (mixed: boolean, lastActivity = 42) => {
    const tools = children
      .slice(0, Math.min(lastActivity, children.length))
      .flatMap((mark, index) =>
        (mixed ? largeMix : index < 26 ? ['shell', 'read_file'] : ['shell']).map((name) => ({
          type: 'response_item',
          timestamp: mark.checkedAt,
          payload: { type: 'function_call', name, call_id: `${index}-${name}` },
        })),
      );
    await writeFile(
      sessionPath,
      [
        { type: 'session_meta', payload: { id: 'receipt' } },
        { type: 'turn_context', timestamp: at(0), payload: { model: 'gpt-5.5' } },
        ...tools,
        {
          type: 'event_msg',
          timestamp: at(lastActivity),
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 100, output_tokens: 21, total_tokens: 121 },
            },
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    return tools.length;
  };
  const runForced = async (
    marks: typeof children,
    maxBuffer: number,
    bounded = false,
    parentChecklistMarks = parents,
  ) => {
    const argv = forcedSessionUsageArgv(
      'receipt',
      'codex',
      sessionPath,
      modulePath,
      marks,
      bounded ? { maxBytes: budget, parentChecklistMarks } : undefined,
    );
    const result = await execute(process.execPath, argv.slice(1), {
      encoding: 'utf8',
      maxBuffer,
      env: { ...process.env, HOME: f.root },
    });
    return result.stdout;
  };
  const runNative = async (
    marks: typeof children,
    parentChecklistMarks = parents,
    usageWindow?: NativeSessionUsageRequest['usageWindow'],
  ) => {
    const request = {
      ...f.request('codex'),
      runnerSessionId: 'receipt',
      sessionPath,
      nativeSession: undefined,
      checklistMarks: marks,
      parentChecklistMarks,
      usageWindow,
    };
    const argv = nativeSessionUsageArgv([request], modulePath, budget);
    const result = await execute(process.execPath, argv.slice(1), {
      encoding: 'utf8',
      maxBuffer: budget,
      env: { ...process.env, HOME: f.root },
    });
    const [row] = JSON.parse(result.stdout);
    assert.ok('output' in row, JSON.stringify(row));
    assert.equal(row.runnerSessionId, request.runnerSessionId);
    assert.equal(row.sessionPath, await realpath(sessionPath));
    assert.ok(Buffer.byteLength(result.stdout) <= budget);
    return row.output;
  };
  const usage = (stdout: string) =>
    parseSessionUsageOutput(stdout, {
      runner: 'codex',
      runnerSessionId: 'receipt',
      runnerSessionPath: sessionPath,
    });

  assert.equal(await writeReceipt(false), 67);
  const normal = await runForced(children, budget, true);
  assert.equal(Buffer.byteLength(normal) <= budget, true);
  const normalUsage = usage(normal);
  const normalTools = normalUsage.toolUsage;
  assert(normalTools);
  assert.equal(normalTools.toolCalls, 67);
  assert.equal(normalTools.steps.filter((step) => step.title?.startsWith('perps-')).length, 41);
  assert.equal(normalUsage.totalTokens, 121);
  assert.equal(await runNative(children), normal);

  const largeToolCount = await writeReceipt(true);
  const largeChildren = children.map((mark, index) =>
    index === 0 ? { ...mark, label: mark.label + '\u2028Unicode separator' } : mark,
  );
  const unrestricted = await runForced(largeChildren, 2 * budget);
  assert.ok(Buffer.byteLength(unrestricted) > budget);
  const fallback = await runForced(parents, budget);
  const bounded = await runForced(largeChildren, budget, true);
  assert.equal(bounded.replace(/\nreceipt_detail_limited=yes\n$/, ''), fallback);
  assert.equal(await runNative(largeChildren), bounded);
  const boundedUsage = usage(bounded);
  const boundedTools = boundedUsage.toolUsage;
  assert(boundedTools);
  assert.equal(boundedTools.toolCalls, largeToolCount);
  assert.deepEqual(boundedTools.toolCallsByName, usage(unrestricted).toolUsage?.toolCallsByName);
  assert.deepEqual(
    boundedTools.steps.flatMap((step) => (step.title ? [step.title] : [])),
    parents.map((mark) => mark.label),
  );
  assert.equal(boundedUsage.totalTokens, 121);
  assert.equal(boundedUsage.runnerSessionId, 'receipt');
  assert.equal(boundedUsage.runnerSessionPath, sessionPath);
  // The final token record follows the child-only boundary, so the parent
  // interval can still retain all of its detail.
  const trailing = usage(await runForced(largeChildren, budget, true, [parents[0]!]));
  assert.equal(trailing.totalTokens, 121);
  assert.equal(trailing.toolUsage?.toolCalls, largeToolCount);
  assert.deepEqual(trailing.toolUsage?.toolCallsByName, boundedTools.toolCallsByName);
  assert.deepEqual(
    trailing.toolUsage?.steps.flatMap((step) => (step.title ? [step.title] : [])),
    [parents[0]!.label],
  );

  // In the zero-length trailing segment, actual activity at the final
  // child mark proves the parent interval ends there.
  await writeReceipt(true, 41);
  const exact = usage(await runForced(largeChildren, budget, true, [parents[0]!]));
  assert.equal(exact.toolUsage?.steps.at(-1)?.endedAt, at(41));
  assert.equal(exact.toolUsage?.toolCalls, largeToolCount);
  assert.equal(exact.totalTokens, 121);

  // The same mark must not extend the parent interval when it alone set the end.
  const earlierToolCount = await writeReceipt(true, 40);
  const unproven = usage(await runForced(largeChildren, budget, true, [parents[0]!]));
  assert.deepEqual(unproven.toolUsage?.steps, []);
  assert.equal(unproven.toolUsage?.toolCalls, earlierToolCount);
  assert.equal(unproven.totalTokens, 121);
  const window = { startedAt: at(0), completedAt: at(41) };
  const windowed = usage(await runNative(largeChildren, [parents[0]!], window));
  const expectedWindow = usage(
    await runSessionUsage({
      repo: '',
      slotId: 'receipt',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'codex',
      usageWindow: window,
      checklistMarks: [parents[0]!],
    }),
  );
  assert.deepEqual(windowed.toolUsage?.steps, expectedWindow.toolUsage?.steps);

  await writeReceipt(true, 35);
  const clippedWindow = { startedAt: at(0), completedAt: at(36) };
  const clippedParents = [...parents, { stepNumber: 3, label: 'Later review', checkedAt: at(43) }];
  const clipped = usage(await runNative(largeChildren, clippedParents, clippedWindow));
  const expectedClipped = usage(
    await runSessionUsage({
      repo: '',
      slotId: 'receipt',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'codex',
      usageWindow: clippedWindow,
      checklistMarks: clippedParents,
    }),
  );
  assert.equal(clipped.toolUsage?.toolCalls, expectedClipped.toolUsage?.toolCalls);
  assert.deepEqual(clipped.toolUsage?.steps, expectedClipped.toolUsage?.steps);

  await writeReceipt(true);

  // A later parent boundary absent from the measured detail cannot be recreated.
  const ambiguous = usage(
    await runForced(largeChildren, budget, true, [{ ...parents[0]!, checkedAt: at(43) }]),
  );
  assert.equal(ambiguous.totalTokens, 121);
  assert.equal(ambiguous.toolUsage?.toolCalls, largeToolCount);
  assert.deepEqual(ambiguous.toolUsage?.steps, []);
  assert.match(ambiguous.toolUsage?.stepsUnavailable ?? '', /exceeds the remote receipt limit/);
  t.diagnostic(
    `bytes normal=${Buffer.byteLength(normal)} expanded=${Buffer.byteLength(unrestricted)} fallback=${Buffer.byteLength(bounded)} limit=${budget}; tools normal=67 fallback=${largeToolCount}; tokens=121`,
  );
});

test('a bounded receipt leaves no Node warning bytes in the daemon output budget', async (t) => {
  const f = await fixture(t);
  const budget = 64 * 1024;
  const warning = path.join(f.root, 'startup-warning.cjs');
  const accounting = path.join(f.root, 'near-boundary.mjs');
  await writeFile(
    warning,
    "process.emitWarning('test Node startup warning', 'ExperimentalWarning');",
  );
  await writeFile(
    accounting,
    `export function runSessionUsage() { return 'turns=1\\n' + ' '.repeat(${budget - 16}); }`,
  );
  const argv = forcedSessionUsageArgv('slot', 'codex', '/receipt.jsonl', accounting, [], {
    maxBytes: budget,
    parentChecklistMarks: [],
  });
  const result = await execute(process.execPath, argv.slice(1), {
    encoding: 'utf8',
    maxBuffer: budget,
    env: { ...process.env, NODE_OPTIONS: `--require ${warning}` },
  });
  assert.match(result.stdout, /^turns=1/);
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= budget);
  assert.equal(result.stderr, '');
});

test('the bounded command does not repeat large parent marks in its shell argument', () => {
  const parents = Array.from({ length: 150 }, (_, index) => ({
    stepNumber: index + 1,
    label: 'parent label '.repeat(35) + index,
    checkedAt: '2026-11-19T00:00:00.000Z',
  }));
  const expanded = [...parents, { ...parents[0]!, label: 'child rule' }];
  const argv = forcedSessionUsageArgv('receipt', 'codex', '/worker.jsonl', modulePath, expanded, {
    maxBytes: 64 * 1024,
    parentChecklistMarks: parents,
  });
  assert.ok(Buffer.byteLength(argv.join(' ')) < 128 * 1024);
  const input = JSON.parse(argv.at(-2)!);
  assert.deepEqual(
    input.receiptBudget.parentChecklistMarks,
    parents.map((_mark, index) => index),
  );
});

test('the remote program prices a tmux Pi turn only through its endpoint-bound request entry', async (t) => {
  const f = await fixture(t);
  const sessionPath = path.join(f.root, 'pi.jsonl');
  const route = {
    endpointId: 'sha256:gateway',
    prices: [['glm', { input: 1, output: 2, cacheRead: null, cacheWrite: null }]] as Array<
      [string, { input: number; output: number; cacheRead: null; cacheWrite: null }]
    >,
  };
  const measure = async (
    endpoint: string | undefined,
    pricing: Parameters<typeof forcedSessionUsageArgv>[6],
  ) => {
    await writeFile(
      sessionPath,
      [
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
        {
          type: 'custom',
          customType: 'farmslot-model-request',
          id: 'r1',
          parentId: 'u1',
          data: {
            provider: 'litellm',
            model: 'glm',
            cost: null,
            ...(endpoint ? { endpoint } : {}),
          },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'r1',
          message: {
            role: 'assistant',
            provider: 'litellm',
            model: 'glm',
            stopReason: 'stop',
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    const argv = forcedSessionUsageArgv(
      'receipt',
      'pi',
      sessionPath,
      modulePath,
      [],
      undefined,
      pricing,
    );
    const result = await execute(process.execPath, argv.slice(1), {
      encoding: 'utf8',
      // The node's own LiteLLM configuration must not price the receipt.
      env: {
        ...process.env,
        HOME: f.root,
        LITELLM_URL: 'https://node-own.invalid',
        LITELLM_API_KEY: 'k',
      },
    });
    return parseSessionUsageOutput(result.stdout, { runner: 'pi' });
  };
  const bound = await measure(route.endpointId, { liteLlmPrices: [], liteLlmRoute: route });
  assert.equal(bound.totalTokens, 1100);
  assert.equal(bound.costUsd, 0.0012);
  const unbound: Array<[string | undefined, Parameters<typeof forcedSessionUsageArgv>[6]]> = [
    ['sha256:other', { liteLlmPrices: [], liteLlmRoute: route }],
    [undefined, { liteLlmPrices: [], liteLlmRoute: route }],
    // A node without route binding reads only the empty list: unpriced, never its own lookup.
    [route.endpointId, { liteLlmPrices: [] }],
  ];
  for (const [endpoint, pricing] of unbound) {
    const unpriced = await measure(endpoint, pricing);
    assert.equal(unpriced.totalTokens, 1100);
    assert.equal(unpriced.costUsd, null);
  }
});

test('native Antigravity accounting reads the bound host journal within its task lease window', async (t) => {
  const f = await fixture(t);
  const binding = {
    id: 'host-session',
    runner: 'antigravity',
    ownerPrincipalId: 'owner',
    executionNodeId: 'proof-node',
    cwd: f.cwd,
    model: 'gemini-4-neon-high',
  };
  let sequence = 0;
  const event = (at: string, value: object) => ({
    event: { sessionId: 'host-session', generation: 'g1', sequence: ++sequence, at, ...value },
  });
  const submitted = (commandId: string, leaseId: string, at: string) => ({
    commands: [{ commandId, leaseId, generation: 'g1', submitted: true }],
    ...event(at, { type: 'command.submitted', commandId }),
  });
  const turn = (at: string, inputTokens: number) =>
    event(at, {
      type: 'turn.completed',
      status: 'completed',
      usage: {
        tokens: {
          inputTokens,
          outputTokens: inputTokens / 10,
          cachedReadTokens: inputTokens * 2,
          thoughtTokens: inputTokens / 20,
          totalTokens: inputTokens + inputTokens / 10 + inputTokens * 2,
        },
      },
    });
  const journal = path.join(f.root, 'native/sessions/host-session.journal');
  await writeFile(
    journal,
    [
      { context: { home: f.root }, info: { ...binding, nativeSessionId: '' } },
      {
        info: { ...binding, nativeSessionId: 'conversation-antigravity' },
        ...event('2026-01-01T00:00:00Z', {
          type: 'session.started',
          nativeId: 'conversation-antigravity',
          data: { model: 'gemini-4-neon-high' },
        }),
      },
      submitted('prior-command', 'prior-lease', '2026-01-01T00:01:00Z'),
      turn('2026-01-01T00:05:00Z', 100_000),
      submitted('run-command', 'run-lease', '2026-01-02T00:00:00Z'),
      event('2026-01-02T00:10:00Z', {
        type: 'tool.started',
        nativeId: 'call-1',
        tool: { name: 'read_file' },
      }),
      turn('2026-01-02T00:30:00Z', 1_000_000),
      submitted('next-command', 'next-lease', '2026-01-03T00:00:00Z'),
      turn('2026-01-03T00:05:00Z', 300_000),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const request = {
    ...f.request('antigravity'),
    provider: 'native-journal',
    usageWindow: { startedAt: '2026-01-01T00:00:00Z', nativeLeaseIds: ['run-lease'] },
  };
  const [row] = await f.run([request]);
  assert.ok(!('error' in row), JSON.stringify(row));
  assert.ok('sessionPath' in row && row.sessionPath === (await realpath(journal)));
  assert.ok('capturedLeaseIds' in row);
  assert.deepEqual(row.capturedLeaseIds, ['run-lease']);
  assert.ok('usageWindow' in row);
  assert.deepEqual(row.usageWindow, {
    startedAt: '2026-01-02T00:00:00.000Z',
    completedAt: '2026-01-02T23:59:59.999Z',
  });
  assert.ok('output' in row && typeof row.output === 'string');
  const usage = parseSessionUsageOutput(row.output, {
    runner: 'antigravity',
    runnerSessionId: 'conversation-antigravity',
  });
  assert.equal(usage.actualModel, 'gemini-4-neon-high');
  assert.equal(usage.turns, 1);
  assert.equal(usage.inputTokens, 1_000_000);
  assert.equal(usage.outputTokens, 100_000);
  assert.equal(usage.cacheRead, 2_000_000);
  assert.equal(usage.reasoningOutputTokens, 50_000);
  assert.equal(usage.totalTokens, 3_100_000);
  // $3 input + $15 output + $0.15 cache read per million: API-equivalent reference cost.
  assert.equal(usage.costUsd, 4.8);
  assert.equal(usage.toolUsage?.toolCalls, 1);

  // Another host journal naming the same conversation cannot supply totals for the bound leases.
  const other = path.join(f.root, 'native/sessions/other-session.journal');
  await writeFile(
    other,
    [
      { info: { ...binding, id: 'other-session', nativeSessionId: 'conversation-antigravity' } },
      turn('2026-01-02T00:30:00Z', 7),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const [explicit] = await f.run([{ ...request, sessionPath: other }]);
  assert.ok('sessionPath' in explicit && explicit.sessionPath === (await realpath(journal)));
  assert.ok('output' in explicit && typeof explicit.output === 'string');
  assert.equal(
    parseSessionUsageOutput(explicit.output, {
      runner: 'antigravity',
      runnerSessionId: 'conversation-antigravity',
    }).totalTokens,
    3_100_000,
  );

  // A conversation the journal does not bind stays unavailable rather than borrowing its usage.
  const [foreign] = await f.run([{ ...request, runnerSessionId: 'another-conversation' }]);
  assert.ok('error' in foreign);
  assert.match(String(foreign.error), /does not bind the recorded conversation/);
});

test('accounting subprocess resolves verified CLI snapshot modules and rejects untrusted paths', async (t) => {
  const { symlink } = await import('node:fs/promises');
  const f = await fixture(t);
  const transcript = path.join(f.root, 'pi-snapshot.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'session', id: 'conversation-pi', cwd: f.cwd },
      {
        type: 'message',
        id: 'a1',
        message: {
          role: 'assistant',
          model: 'fixture-model',
          usage: { input: 10, output: 5, cost: { total: 0.001 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const stubSource = `export async function runSessionUsage() { return 'turns=1\\ntotal_tokens=15\\ncost_usd=0.0010000000\\n'; }\n`;
  const rev = 'a'.repeat(40);
  const rev2 = 'b'.repeat(40);

  // Verified deploy-node.sh --refresh-cli layouts under configured CLI roots (Layout 1 & Layout 2).
  for (const { label, rootEnv, snapshotRoot, relativeModule } of [
    {
      label: 'layout1-src',
      rootEnv: { HOME: f.root },
      snapshotRoot: path.join(f.root, '.local', 'share', 'farmslot-cli', rev),
      relativeModule: ['packages', 'slot-config', 'src', 'session-usage.js'],
    },
    {
      label: 'layout2-dist',
      rootEnv: { HOME: f.root, FARMSLOT_HOME: path.join(f.root, 'farm-home') },
      snapshotRoot: path.join(f.root, 'farm-home', 'code', 'cli', rev2),
      relativeModule: ['packages', 'slot-config', 'dist', 'session-usage.js'],
    },
  ]) {
    const sha = path.basename(snapshotRoot);
    const cliEntry = path.join(snapshotRoot, 'packages', 'cli', 'bin', 'farmslot.mjs');
    const pathBin = path.join(f.root, 'bin-' + label);
    const moduleFile = path.join(snapshotRoot, ...relativeModule);
    await mkdir(path.dirname(cliEntry), { recursive: true });
    await mkdir(pathBin, { recursive: true });
    await mkdir(path.dirname(moduleFile), { recursive: true });
    await writeFile(cliEntry, '#!/usr/bin/env node\n', { mode: 0o755 });
    await writeFile(path.join(snapshotRoot, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha }));
    await writeFile(
      path.join(snapshotRoot, 'packages', 'cli', 'PREBUILT.json'),
      JSON.stringify({ revision: sha, files: 1 }),
    );
    await writeFile(moduleFile, stubSource);
    await symlink(cliEntry, path.join(pathBin, 'farmslot'));

    const argv = forcedSessionUsageArgv('slot-snapshot', 'pi', transcript, undefined);
    const result = await execute(process.execPath, argv.slice(1), {
      cwd: f.cwd,
      encoding: 'utf8',
      env: { ...process.env, ...rootEnv, PATH: pathBin, FORCE_COLOR: '0' },
    });
    assert.match(result.stdout, /total_tokens=15/);
    assert.match(result.stdout, /cost_usd=0\.0010000000/);
  }

  // Layout 2 with a shared shell shim on PATH: FARMSLOT_HOME/code/bin/farmslot resolves first.
  const shimFarmHome = path.join(f.root, 'farm-home-shim');
  const shimRev = 'c'.repeat(40);
  const shimSnap = path.join(shimFarmHome, 'code', 'cli', shimRev);
  const shimCli = path.join(shimSnap, 'packages', 'cli', 'bin', 'farmslot.mjs');
  const shimMod = path.join(shimSnap, 'packages', 'slot-config', 'src', 'session-usage.js');
  const shimDirectBin = path.join(shimFarmHome, 'code', 'bin');
  const shimPathBin = path.join(f.root, 'bin-shell-shim');
  await mkdir(path.dirname(shimCli), { recursive: true });
  await mkdir(path.dirname(shimMod), { recursive: true });
  await mkdir(shimDirectBin, { recursive: true });
  await mkdir(shimPathBin, { recursive: true });
  await writeFile(shimCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(shimSnap, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha: shimRev }));
  await writeFile(
    path.join(shimSnap, 'packages', 'cli', 'PREBUILT.json'),
    JSON.stringify({ revision: shimRev, files: 1 }),
  );
  await writeFile(shimMod, stubSource);
  await symlink(shimCli, path.join(shimDirectBin, 'farmslot'));
  await writeFile(
    path.join(shimPathBin, 'farmslot'),
    '#!/bin/sh\nexec "${FARMSLOT_HOME}/code/bin/farmslot" "$@"\n',
    { mode: 0o755 },
  );
  const shimResult = await execute(
    process.execPath,
    forcedSessionUsageArgv('slot-shim', 'pi', transcript, undefined).slice(1),
    {
      cwd: f.cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: f.root,
        FARMSLOT_HOME: shimFarmHome,
        PATH: shimPathBin,
        FORCE_COLOR: '0',
      },
    },
  );
  assert.match(shimResult.stdout, /total_tokens=15/);
  assert.match(shimResult.stdout, /cost_usd=0\.0010000000/);

  const assertRejected = async (
    cwd: string,
    pathEnv: string,
    extraEnv: Record<string, string> = {},
  ) => {
    const argv = forcedSessionUsageArgv('slot-untrusted', 'pi', transcript, undefined);
    await assert.rejects(
      execute(process.execPath, argv.slice(1), {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, HOME: f.root, ...extraEnv, PATH: pathEnv, FORCE_COLOR: '0' },
      }),
      (error: unknown) => {
        const stderr =
          error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
        assert.match(stderr, /Installed CLI accounting module is unavailable/);
        assert.doesNotMatch(stderr, /UNTRUSTED_CODE_EXECUTED/);
        return true;
      },
    );
  };

  // (a) Untrusted cwd with node_modules/@farmslot/slot-config must never execute.
  const untrustedCwd = path.join(f.root, 'untrusted-pr-checkout');
  const planted = path.join(
    untrustedCwd,
    'node_modules',
    '@farmslot',
    'slot-config',
    'dist',
    'session-usage.js',
  );
  await mkdir(path.dirname(planted), { recursive: true });
  await writeFile(planted, `throw new Error('UNTRUSTED_CODE_EXECUTED');\n`);
  const emptyBin = path.join(f.root, 'empty-cli-bin');
  await mkdir(emptyBin, { recursive: true });
  await writeFile(path.join(emptyBin, 'farmslot'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await assertRejected(untrustedCwd, emptyBin);

  // (b) Relative PATH entry (e.g. ./bin) must be ignored even with valid snapshot markers.
  const relWork = path.join(f.root, 'rel-path-work');
  const relFarmHome = path.join(relWork, 'farm-home');
  const relSnap = path.join(relFarmHome, 'code', 'cli', rev);
  const relCli = path.join(relSnap, 'packages', 'cli', 'bin', 'farmslot.mjs');
  const relBin = path.join(relWork, 'bin');
  const relMod = path.join(relSnap, 'packages', 'slot-config', 'src', 'session-usage.js');
  await mkdir(path.dirname(relCli), { recursive: true });
  await mkdir(relBin, { recursive: true });
  await mkdir(path.dirname(relMod), { recursive: true });
  await writeFile(relCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(relSnap, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha: rev }));
  await writeFile(
    path.join(relSnap, 'packages', 'cli', 'PREBUILT.json'),
    JSON.stringify({ revision: rev }),
  );
  await writeFile(relMod, `throw new Error('UNTRUSTED_CODE_EXECUTED');\n`);
  await symlink(relCli, path.join(relBin, 'farmslot'));
  await assertRejected(relWork, './bin', { FARMSLOT_HOME: relFarmHome });

  // (c) Forged checkout outside any configured CLI root must be rejected even with matching markers.
  const forgedRoot = path.join(f.root, 'arbitrary-checkout', rev);
  const forgedCli = path.join(forgedRoot, 'packages', 'cli', 'bin', 'farmslot.mjs');
  const forgedBin = path.join(f.root, 'bin-forged');
  const forgedMod = path.join(forgedRoot, 'packages', 'slot-config', 'src', 'session-usage.js');
  await mkdir(path.dirname(forgedCli), { recursive: true });
  await mkdir(forgedBin, { recursive: true });
  await mkdir(path.dirname(forgedMod), { recursive: true });
  await writeFile(forgedCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(forgedRoot, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha: rev }));
  await writeFile(
    path.join(forgedRoot, 'packages', 'cli', 'PREBUILT.json'),
    JSON.stringify({ revision: rev }),
  );
  await writeFile(forgedMod, `throw new Error('UNTRUSTED_CODE_EXECUTED');\n`);
  await symlink(forgedCli, path.join(forgedBin, 'farmslot'));
  await assertRejected(f.cwd, forgedBin);

  // (d) Mismatched DEPLOYED-REVISION.json / PREBUILT.json markers inside a trusted CLI root must be rejected.
  const badMarkerHome = path.join(f.root, 'bad-marker-home');
  const badMarkerRoot = path.join(badMarkerHome, 'code', 'cli', rev);
  const badMarkerCli = path.join(badMarkerRoot, 'packages', 'cli', 'bin', 'farmslot.mjs');
  const badMarkerBin = path.join(f.root, 'bin-bad-marker');
  const badMarkerMod = path.join(
    badMarkerRoot,
    'packages',
    'slot-config',
    'src',
    'session-usage.js',
  );
  await mkdir(path.dirname(badMarkerCli), { recursive: true });
  await mkdir(badMarkerBin, { recursive: true });
  await mkdir(path.dirname(badMarkerMod), { recursive: true });
  await writeFile(badMarkerCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(badMarkerRoot, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha: rev }));
  await writeFile(
    path.join(badMarkerRoot, 'packages', 'cli', 'PREBUILT.json'),
    JSON.stringify({ revision: rev2 }),
  );
  await writeFile(badMarkerMod, `throw new Error('UNTRUSTED_CODE_EXECUTED');\n`);
  await symlink(badMarkerCli, path.join(badMarkerBin, 'farmslot'));
  await assertRejected(f.cwd, badMarkerBin, { FARMSLOT_HOME: badMarkerHome });

  // (e) Candidate symlink escaping snapshotRoot inside a trusted CLI root must be rejected.
  const escapeHome = path.join(f.root, 'escape-home');
  const escapeRoot = path.join(escapeHome, 'code', 'cli', rev);
  const escapeCli = path.join(escapeRoot, 'packages', 'cli', 'bin', 'farmslot.mjs');
  const escapeBin = path.join(f.root, 'bin-escape');
  const outsideMod = path.join(f.root, 'outside-session-usage.js');
  const escapeMod = path.join(escapeRoot, 'packages', 'slot-config', 'src', 'session-usage.js');
  await mkdir(path.dirname(escapeCli), { recursive: true });
  await mkdir(escapeBin, { recursive: true });
  await mkdir(path.dirname(escapeMod), { recursive: true });
  await writeFile(escapeCli, '#!/usr/bin/env node\n', { mode: 0o755 });
  await writeFile(path.join(escapeRoot, 'DEPLOYED-REVISION.json'), JSON.stringify({ sha: rev }));
  await writeFile(
    path.join(escapeRoot, 'packages', 'cli', 'PREBUILT.json'),
    JSON.stringify({ revision: rev }),
  );
  await writeFile(outsideMod, `throw new Error('UNTRUSTED_CODE_EXECUTED');\n`);
  await symlink(outsideMod, escapeMod);
  await symlink(escapeCli, path.join(escapeBin, 'farmslot'));
  await assertRejected(f.cwd, escapeBin, { FARMSLOT_HOME: escapeHome });

  const localModule = resolveLocalSessionUsageModulePath();
  assert.ok(localModule && /session-usage\.(js|ts)$/.test(localModule), String(localModule));
});

test('native Pi accounting with empty liteLlmPrices keeps verified quotes and leaves legacy SDK totals unpriced', async (t) => {
  const f = await fixture(t);
  const quotedPath = path.join(f.root, 'native-quoted.jsonl');
  const legacyPath = path.join(f.root, 'native-legacy.jsonl');
  await writeFile(
    quotedPath,
    [
      { type: 'session', id: 'conversation-pi', cwd: f.cwd },
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        parentId: 'u1',
        data: {
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          stopReason: 'stop',
          usage: {
            input: 1000,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.000286, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  await writeFile(
    legacyPath,
    [
      { type: 'session', id: 'conversation-pi', cwd: f.cwd },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        data: { provider: 'litellm', model: 'deepseek-v4p1-flash' },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          stopReason: 'stop',
          usage: {
            input: 1000,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.0176, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  const [quotedRow, legacyRow] = await f.run([
    {
      ...f.request('pi'),
      key: 'quoted',
      nativeSession: undefined,
      sessionPath: quotedPath,
      liteLlmPrices: [],
    },
    {
      ...f.request('pi'),
      key: 'legacy',
      nativeSession: undefined,
      sessionPath: legacyPath,
      liteLlmPrices: [],
    },
  ]);
  assert.ok('output' in quotedRow && typeof quotedRow.output === 'string');
  assert.match(quotedRow.output, /cost_usd=0\.0002860000/);
  assert.ok('output' in legacyRow && typeof legacyRow.output === 'string');
  assert.doesNotMatch(legacyRow.output, /cost_usd=/);
});

test('receipt compaction trims verbose toolCallsByName before dropping checklist steps', async (t) => {
  const f = await fixture(t);
  const budget = 64 * 1024;
  const at = (minute: number, second = 0) =>
    new Date(Date.UTC(2026, 10, 19, 0, minute, second)).toISOString();
  const marks = Array.from({ length: 18 }, (_, index) => ({
    stepNumber: index + 1,
    label: `${index + 1}. Checklist step ${index + 1}`,
    checkedAt: at(index + 1, 0),
  }));
  const noisyNames = Array.from(
    { length: 65 },
    (_, index) => `mcp__workspace_server__inspect_very_verbose_checklist_target_${index + 1}`,
  );
  const sessionPath = path.join(f.root, 'noisy-steps.jsonl');
  const toolRecords = marks.flatMap((_mark, stepIndex) =>
    noisyNames.map((name, toolIndex) => ({
      type: 'response_item',
      timestamp: at(stepIndex, (toolIndex % 55) + 1),
      payload: { type: 'function_call', name, call_id: `${stepIndex}-${toolIndex}` },
    })),
  );
  await writeFile(
    sessionPath,
    [
      { type: 'session_meta', payload: { id: 'noisy-steps' } },
      { type: 'turn_context', timestamp: at(0, 0), payload: { model: 'gpt-5.5' } },
      ...toolRecords,
      {
        type: 'event_msg',
        timestamp: at(18, 0),
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 } },
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );

  // Confirm unrestricted receipt actually exceeds the 64 KB remote receipt limit.
  const unrestrictedArgv = forcedSessionUsageArgv('noisy', 'codex', sessionPath, modulePath, marks);
  const unrestricted = await execute(process.execPath, unrestrictedArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: 4 * budget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(unrestricted.stdout, 'utf8') > budget);

  // (a) forcedSessionUsageArgv without parentChecklistMarks keeps all 18 steps cleanly.
  const forcedArgv = forcedSessionUsageArgv('noisy', 'codex', sessionPath, modulePath, marks, {
    maxBytes: budget,
  });
  const forced = await execute(process.execPath, forcedArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: budget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(forced.stdout, 'utf8') <= budget);
  const forcedUsage = parseSessionUsageOutput(forced.stdout, {
    runner: 'codex',
    runnerSessionId: 'noisy-steps',
    runnerSessionPath: sessionPath,
  });
  assert.equal(forcedUsage.totalTokens, 600);
  assert.equal(forcedUsage.toolUsage?.toolCalls, toolRecords.length);
  assert.equal(
    forcedUsage.toolUsage?.steps.filter((step) => step.stepNumber !== undefined).length,
    18,
  );
  assert.equal(forcedUsage.toolUsage?.stepsUnavailable, undefined);
  assert.equal(
    forcedUsage.toolUsage?.steps.reduce((sum, step) => sum + step.toolCalls, 0),
    toolRecords.length,
  );
  for (const step of forcedUsage.toolUsage?.steps ?? []) {
    assert.equal(
      Object.values(step.toolCallsByName).reduce((sum, count) => sum + count, 0),
      step.toolCalls,
      'compacted per-step toolCallsByName preserves exact per-step call totals',
    );
  }

  // (b) nativeSessionUsageArgv with identical parentChecklistMarks also keeps all 18 steps.
  const nativeArgv = nativeSessionUsageArgv(
    [
      {
        ...f.request('codex'),
        runnerSessionId: 'noisy-steps',
        sessionPath,
        nativeSession: undefined,
        checklistMarks: marks,
        parentChecklistMarks: marks,
      },
    ],
    modulePath,
    budget,
  );
  const nativeResult = await execute(process.execPath, nativeArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: budget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(nativeResult.stdout, 'utf8') <= budget);
  const [nativeRow] = JSON.parse(nativeResult.stdout) as Array<{ output?: string }>;
  assert.ok(nativeRow?.output);
  const nativeUsage = parseSessionUsageOutput(nativeRow.output, {
    runner: 'codex',
    runnerSessionId: 'noisy-steps',
    runnerSessionPath: sessionPath,
  });
  assert.equal(
    nativeUsage.toolUsage?.steps.filter((step) => step.stepNumber !== undefined).length,
    18,
  );
  assert.equal(nativeUsage.toolUsage?.stepsUnavailable, undefined);
  assert.equal(nativeUsage.toolUsage?.toolCalls, toolRecords.length);

  // (b2) Subtask collapse whose parent steps still exceed budget keeps the proven parent steps
  // by trimming per-step toolCallsByName rather than falling back to totalsOnly.
  const parentSubset = [marks[5]!, marks[11]!, marks[17]!];
  const subsetBudget = 16 * 1024;
  const subsetArgv = forcedSessionUsageArgv('subset', 'codex', sessionPath, modulePath, marks, {
    maxBytes: subsetBudget,
    parentChecklistMarks: parentSubset,
  });
  const subsetResult = await execute(process.execPath, subsetArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: subsetBudget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(subsetResult.stdout, 'utf8') <= subsetBudget);
  const subsetUsage = parseSessionUsageOutput(subsetResult.stdout, {
    runner: 'codex',
    runnerSessionId: 'noisy-steps',
    runnerSessionPath: sessionPath,
  });
  assert.deepEqual(
    subsetUsage.toolUsage?.steps.flatMap((step) => (step.title ? [step.title] : [])),
    parentSubset.map((mark) => mark.label),
  );
  assert.equal(subsetUsage.toolUsage?.stepsUnavailable, undefined);
  assert.equal(subsetUsage.toolUsage?.toolCalls, toolRecords.length);

  // (c) Extreme top-level toolCallsByName (> budget on its own) still preserves all 18 steps
  // by dropping per-step maps and capping top-level names with an exact total count.
  const extremePath = path.join(f.root, 'extreme-top-names.jsonl');
  const extremeRecords = Array.from({ length: 275 }, (_, index) => ({
    type: 'response_item',
    timestamp: at(index % 18, 10),
    payload: {
      type: 'function_call',
      name: `cd "/Users/dev/worktree/project" && run_long_command_${index}_${'z'.repeat(260)}`,
      call_id: `ext-${index}`,
    },
  }));
  await writeFile(
    extremePath,
    [
      { type: 'session_meta', payload: { id: 'extreme' } },
      { type: 'turn_context', timestamp: at(0, 0), payload: { model: 'gpt-5.5' } },
      ...extremeRecords,
      {
        type: 'event_msg',
        timestamp: at(18, 0),
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 } },
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );
  const extremeArgv = forcedSessionUsageArgv('extreme', 'codex', extremePath, modulePath, marks, {
    maxBytes: budget,
  });
  const extreme = await execute(process.execPath, extremeArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: budget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(extreme.stdout, 'utf8') <= budget);
  const extremeUsage = parseSessionUsageOutput(extreme.stdout, {
    runner: 'codex',
    runnerSessionId: 'extreme',
    runnerSessionPath: extremePath,
  });
  assert.equal(
    extremeUsage.toolUsage?.steps.filter((step) => step.stepNumber !== undefined).length,
    18,
  );
  assert.equal(extremeUsage.toolUsage?.stepsUnavailable, undefined);
  assert.equal(extremeUsage.toolUsage?.toolCalls, 275);
  assert.equal(
    Object.values(extremeUsage.toolUsage?.toolCallsByName ?? {}).reduce((sum, n) => sum + n, 0),
    275,
  );
  assert.ok(Object.keys(extremeUsage.toolUsage?.toolCallsByName ?? {}).length <= 17);

  // (d) Tight budget where even empty-map steps cannot fit still falls back cleanly to totalsOnly.
  const tinyBudget = 2048;
  const tinyArgv = forcedSessionUsageArgv('tiny', 'codex', extremePath, modulePath, marks, {
    maxBytes: tinyBudget,
  });
  const tiny = await execute(process.execPath, tinyArgv.slice(1), {
    encoding: 'utf8',
    maxBuffer: tinyBudget,
    env: { ...process.env, HOME: f.root },
  });
  assert.ok(Buffer.byteLength(tiny.stdout, 'utf8') <= tinyBudget);
  const tinyUsage = parseSessionUsageOutput(tiny.stdout, {
    runner: 'codex',
    runnerSessionId: 'extreme',
    runnerSessionPath: extremePath,
  });
  assert.deepEqual(tinyUsage.toolUsage?.steps, []);
  assert.match(tinyUsage.toolUsage?.stepsUnavailable ?? '', /exceeds the remote receipt limit/);
  assert.equal(tinyUsage.toolUsage?.toolCalls, 275);
  assert.equal(
    Object.values(tinyUsage.toolUsage?.toolCallsByName ?? {}).reduce((sum, n) => sum + n, 0),
    275,
  );
});
