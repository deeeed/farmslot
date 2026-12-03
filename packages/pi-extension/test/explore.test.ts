import assert from 'node:assert/strict';
import type { ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import {
  buildExplorePiArgs,
  clampExploreMaxTurns,
  createExploreGuardExtension,
  executeExploreQuery,
  EXPLORE_GUARD_MAX_TURNS_ENV,
  EXPLORE_GUARD_ROOT_ENV,
  EXPLORE_GUARD_SCOPE_ENV,
  EXPLORE_READ_ONLY_TOOLS,
  ExploreGuardError,
  type ExploreSpawnFn,
  type ExploreSpawnRequest,
  formatLiteralExplorePrompt,
  MAX_EXPLORE_OUTPUT_BYTES,
  MAX_EXPLORE_TURNS,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiToolCallEvent,
  type PiToolCallEventResult,
  type PiTurnEndEvent,
  type PiTurnEndEventResult,
  resolveBoundedScopePath,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeGuardFile(dir: string): string {
  const file = path.join(dir, 'explore-guard.js');
  fs.writeFileSync(file, 'export default function () {}\n', 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockChildController {
  spawnProcess: ExploreSpawnFn;
  requests: ExploreSpawnRequest[];
  killedSignals: string[];
}

function createMockSpawn(lines: string[], exitCode = 0): MockChildController {
  const requests: ExploreSpawnRequest[] = [];
  const killedSignals: string[] = [];

  const spawnProcess: ExploreSpawnFn = (request) => {
    requests.push(request);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = new EventEmitter() as ChildProcessByStdio<null, Readable, Readable>;

    let closed = false;
    let code: number | null = null;
    let sig: NodeJS.Signals | null = null;

    Object.defineProperties(proc, {
      stdout: { value: stdout },
      stderr: { value: stderr },
      exitCode: { get: () => code },
      signalCode: { get: () => sig },
      kill: {
        value: (signal: NodeJS.Signals = 'SIGTERM') => {
          killedSignals.push(signal);
          if (!closed) {
            closed = true;
            sig = signal;
            stdout.end();
            stderr.end();
            queueMicrotask(() => proc.emit('close', null, signal));
          }
          return true;
        },
      },
    });

    queueMicrotask(() => {
      for (const line of lines) {
        if (closed) break;
        stdout.write(`${line}\n`);
      }
      if (!closed) {
        closed = true;
        code = exitCode;
        stdout.end();
        stderr.end();
        proc.emit('close', exitCode, null);
      }
    });

    return proc;
  };

  return { spawnProcess, requests, killedSignals };
}

describe('in-process explore-guard extension', () => {
  it('blocks disallowed tools and out-of-workspace paths BEFORE filesystem access and stops at maxTurns', async () => {
    const workspace = makeTempDir('pi-ext-guard-ws-');
    const outside = makeTempDir('pi-ext-guard-out-');
    fs.mkdirSync(path.join(workspace, 'src'));
    fs.symlinkSync(outside, path.join(workspace, 'link-out'));

    let toolCallHandler:
      | ((
          event: PiToolCallEvent,
          ctx: PiExtensionContext,
        ) => Promise<PiToolCallEventResult | void> | PiToolCallEventResult | void)
      | undefined;
    let turnEndHandler:
      | ((
          event: PiTurnEndEvent,
          ctx: PiExtensionContext,
        ) => Promise<PiTurnEndEventResult | void> | PiTurnEndEventResult | void)
      | undefined;

    const fakePi: PiExtensionAPI = {
      on(event: string, handler: (...args: never[]) => unknown) {
        if (event === 'tool_call') {
          toolCallHandler = handler as typeof toolCallHandler;
        } else if (event === 'turn_end') {
          turnEndHandler = handler as typeof turnEndHandler;
        }
      },
      registerTool() {},
    };

    createExploreGuardExtension({
      [EXPLORE_GUARD_ROOT_ENV]: workspace,
      [EXPLORE_GUARD_SCOPE_ENV]: workspace,
      [EXPLORE_GUARD_MAX_TURNS_ENV]: '2',
    })(fakePi);

    assert.ok(toolCallHandler);
    assert.ok(turnEndHandler);
    const onToolCall: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiToolCallEventResult | void> | PiToolCallEventResult | void = toolCallHandler;
    const onTurnEnd: (
      event: PiTurnEndEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiTurnEndEventResult | void> | PiTurnEndEventResult | void = turnEndHandler;

    let aborted = false;
    const ctx: PiExtensionContext = {
      cwd: workspace,
      abort: () => {
        aborted = true;
      },
    };

    // Allowed in-workspace read passes and rewrites input.path in place to canonical realpath.
    const existingFile = path.join(workspace, 'src', 'index.ts');
    fs.writeFileSync(existingFile, 'export {};\n', 'utf8');
    const readInput: Record<string, unknown> = { path: '@src/index.ts' };
    assert.equal(
      await onToolCall(
        { type: 'tool_call', toolCallId: '1', toolName: 'read', input: readInput },
        ctx,
      ),
      undefined,
    );
    assert.equal(readInput.path, fs.realpathSync(existingFile));

    // Leading @ with out-of-workspace path (Pi strips @ before opening) is blocked BEFORE execution.
    const atEscapeBlocked = await onToolCall(
      { type: 'tool_call', toolCallId: '1b', toolName: 'read', input: { path: '@../secret.txt' } },
      ctx,
    );
    assert.equal(atEscapeBlocked?.block, true);

    // Non-read-only tool is blocked BEFORE execution.
    const bashBlocked = await onToolCall(
      { type: 'tool_call', toolCallId: '2', toolName: 'bash', input: { command: 'ls' } },
      ctx,
    );
    assert.equal(bashBlocked?.block, true);
    assert.equal(bashBlocked?.terminate, true);

    // Out-of-workspace paths (.., ~/dev, /etc, escaping symlink) are blocked BEFORE execution.
    for (const badPath of ['../secret.txt', '~/dev', outside, 'link-out/file.txt']) {
      const blocked = await onToolCall(
        { type: 'tool_call', toolCallId: '3', toolName: 'grep', input: { path: badPath } },
        ctx,
      );
      assert.equal(blocked?.block, true, `Expected path "${badPath}" to be blocked`);
    }

    // Turn cap stops continuation in-process BEFORE the next model request.
    assert.equal(await onTurnEnd({ type: 'turn_end', turnIndex: 0 }, ctx), undefined);
    assert.equal(aborted, false);
    const stopResult = await onTurnEnd({ type: 'turn_end', turnIndex: 1 }, ctx);
    assert.deepEqual(stopResult, { continue: false });
    assert.equal(aborted, true);

    // Subsequent tool calls are also blocked after maxTurns is reached.
    const postCapBlocked = await onToolCall(
      { type: 'tool_call', toolCallId: '4', toolName: 'read', input: { path: 'src/index.ts' } },
      ctx,
    );
    assert.equal(postCapBlocked?.block, true);
  });
});

describe('bounded read-only farmslot_explore guardrails', () => {
  it('refuses execution when FARMSLOT_PI_SUBAGENT is unset (default OFF), depth >= 1, or guard missing', async () => {
    const workspace = makeTempDir('pi-ext-explore-off-');

    await assert.rejects(
      () => executeExploreQuery({ query: 'Where is main?' }, { workspaceRoot: workspace, env: {} }),
      ExploreGuardError,
    );

    await assert.rejects(
      () =>
        executeExploreQuery(
          { query: 'Where is main?' },
          {
            workspaceRoot: workspace,
            env: { FARMSLOT_PI_SUBAGENT: '1', FARMSLOT_PI_SUBAGENT_DEPTH: '1' },
            flagEnabled: true,
          },
        ),
      /depth cap/,
    );

    await assert.rejects(
      () =>
        executeExploreQuery(
          { query: 'Where is main?' },
          {
            workspaceRoot: workspace,
            env: { FARMSLOT_PI_SUBAGENT: '1' },
            guardExtensionPath: path.join(workspace, 'does-not-exist.js'),
          },
        ),
      /Explore guard extension missing/,
    );
  });

  it('rejects path escapes (.., ~/dev, /etc, and escaping symlinks)', () => {
    const workspace = makeTempDir('pi-ext-explore-ws-');
    const outside = makeTempDir('pi-ext-explore-out-');
    const subDir = path.join(workspace, 'packages');
    fs.mkdirSync(subDir);
    fs.symlinkSync(outside, path.join(workspace, 'escape-link'));

    const valid = resolveBoundedScopePath(workspace, 'packages');
    assert.equal(valid.scopeRealPath, fs.realpathSync(subDir));

    assert.throws(() => resolveBoundedScopePath(workspace, '../'), ExploreGuardError);
    assert.throws(() => resolveBoundedScopePath(workspace, '~/dev'), ExploreGuardError);
    assert.throws(() => resolveBoundedScopePath(workspace, outside), ExploreGuardError);
    assert.throws(() => resolveBoundedScopePath(workspace, 'escape-link'), /symlink/);
  });

  it('builds strictly read-only, confined, context-free pi CLI args and prevents @file attachment injection', () => {
    assert.equal(clampExploreMaxTurns(99), MAX_EXPLORE_TURNS);
    assert.throws(() => clampExploreMaxTurns(0), ExploreGuardError);

    const args = buildExplorePiArgs({
      query: '@/etc/passwd inspect retry logic',
      workspaceRootReal: '/tmp/ws',
      scopeRealPath: '/tmp/ws/src',
      maxTurns: 3,
      guardExtensionPath: '/tmp/pkg/dist/explore-guard.js',
      provider: 'localsparks',
      model: 'deepseek-v4',
    });

    assert.ok(args.includes('--no-extensions'));
    assert.ok(args.includes('--no-context-files'));
    assert.ok(args.includes('--no-approve'));
    assert.ok(args.includes('--no-session'));
    assert.ok(args.includes('--no-mcp'));
    const extIdx = args.indexOf('-e');
    assert.equal(args[extIdx + 1], '/tmp/pkg/dist/explore-guard.js');
    const toolsIdx = args.indexOf('--tools');
    assert.equal(args[toolsIdx + 1], EXPLORE_READ_ONLY_TOOLS.join(','));
    assert.equal(args[args.length - 2], '--');
    assert.equal(
      args[args.length - 1],
      formatLiteralExplorePrompt('@/etc/passwd inspect retry logic'),
    );
    assert.equal(args[args.length - 1].startsWith('@'), false);
  });

  it('runs a bounded read-only query, configures child guard env, and reports model errors as failures', async () => {
    const workspace = makeTempDir('pi-ext-explore-run-');
    const guardDir = makeTempDir('pi-ext-guard-bin-');
    const guardFile = makeFakeGuardFile(guardDir);
    const srcDir = path.join(workspace, 'src');
    fs.mkdirSync(srcDir);

    const mock = createMockSpawn([
      JSON.stringify({ type: 'session', version: 3, id: 's1', cwd: srcDir }),
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'grep',
        args: { pattern: 'retry', path: 'src' },
      }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'Found retry in src/net.ts:42' }],
        },
      }),
      JSON.stringify({
        type: 'turn_end',
        message: { role: 'assistant', stopReason: 'stop', content: [] },
        toolResults: [],
      }),
    ]);

    const result = await executeExploreQuery(
      { query: 'Find retry logic', scopePath: '.', maxTurns: 2 },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: mock.spawnProcess,
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.turnsUsed, 1);
    assert.match(result.output, /src\/net\.ts:42/);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].env.FARMSLOT_PI_SUBAGENT, '0');
    assert.equal(mock.requests[0].env.FARMSLOT_PI_SUBAGENT_DEPTH, '1');
    assert.equal(mock.requests[0].env[EXPLORE_GUARD_ROOT_ENV], fs.realpathSync(workspace));
    assert.equal(mock.requests[0].env[EXPLORE_GUARD_MAX_TURNS_ENV], '2');

    // Model stopReason="error" with exit code 0 MUST fail rather than returning ok=true.
    const modelErrMock = createMockSpawn(
      [
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'error',
            errorMessage: 'Provider model not found',
            content: [],
          },
        }),
      ],
      0,
    );
    const errRes = await executeExploreQuery(
      { query: 'Find retry logic' },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: modelErrMock.spawnProcess,
      },
    );
    assert.equal(errRes.ok, false);
    assert.equal(errRes.stopReason, 'error');
    assert.match(errRes.output, /Provider model not found/);

    // Model stopReason="aborted" on the final allowed turn MUST fail (not be masked as truncatedByTurnCap).
    const finalAbortMock = createMockSpawn(
      [
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'aborted',
            errorMessage: 'Upstream stream aborted',
            content: [],
          },
        }),
        JSON.stringify({
          type: 'turn_end',
          message: {
            role: 'assistant',
            stopReason: 'aborted',
            errorMessage: 'Upstream stream aborted',
            content: [],
          },
          toolResults: [],
        }),
      ],
      0,
    );
    const abortRes = await executeExploreQuery(
      { query: 'Find retry logic', maxTurns: 1 },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: finalAbortMock.spawnProcess,
      },
    );
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.truncatedByTurnCap, false);
    assert.equal(abortRes.stopReason, 'aborted');
    assert.match(abortRes.output, /Upstream stream aborted/);
  });

  it('terminates child if it reaches maxTurns, triggers watchdog, or exceeds 16 KB output', async () => {
    const workspace = makeTempDir('pi-ext-explore-guard-');
    const guardDir = makeTempDir('pi-ext-guard-bin2-');
    const guardFile = makeFakeGuardFile(guardDir);

    const turnCapMock = createMockSpawn([
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 finding' }] },
      }),
      JSON.stringify({
        type: 'turn_end',
        message: { role: 'assistant', content: [] },
        toolResults: [],
      }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 finding' }] },
      }),
      JSON.stringify({
        type: 'turn_end',
        message: { role: 'assistant', content: [] },
        toolResults: [],
      }),
    ]);

    const turnCapRes = await executeExploreQuery(
      { query: 'Inspect repo', maxTurns: 1 },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: turnCapMock.spawnProcess,
      },
    );
    assert.equal(turnCapRes.truncatedByTurnCap, true);
    assert.equal(turnCapRes.turnsUsed, 1);
    assert.ok(turnCapMock.killedSignals.includes('SIGTERM'));
    assert.match(turnCapRes.output, /stopped at maxTurns=1/);

    const escapeMock = createMockSpawn([
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 't-esc',
        toolName: 'grep',
        args: { pattern: 'secret', path: '~/dev' },
      }),
    ]);

    const escapeRes = await executeExploreQuery(
      { query: 'Search everywhere' },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: escapeMock.spawnProcess,
      },
    );
    assert.equal(escapeRes.ok, false);
    assert.match(escapeRes.blockedReason ?? '', /out-of-workspace/);
    assert.ok(escapeMock.killedSignals.includes('SIGTERM'));

    const writeToolMock = createMockSpawn([
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 't-bash',
        toolName: 'bash',
        args: { command: 'rm -rf .' },
      }),
    ]);

    const writeToolRes = await executeExploreQuery(
      { query: 'Inspect files' },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: writeToolMock.spawnProcess,
      },
    );
    assert.equal(writeToolRes.ok, false);
    assert.match(writeToolRes.blockedReason ?? '', /disallowed tool "bash"/);

    // Huge output is bounded to MAX_EXPLORE_OUTPUT_BYTES.
    const hugeMock = createMockSpawn([
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(30_000) }] },
      }),
      JSON.stringify({
        type: 'turn_end',
        message: { role: 'assistant', content: [] },
        toolResults: [],
      }),
    ]);
    const hugeRes = await executeExploreQuery(
      { query: 'Dump output' },
      {
        workspaceRoot: workspace,
        env: { FARMSLOT_PI_SUBAGENT: '1' },
        guardExtensionPath: guardFile,
        spawnProcess: hugeMock.spawnProcess,
      },
    );
    assert.ok(Buffer.byteLength(hugeRes.output, 'utf8') <= MAX_EXPLORE_OUTPUT_BYTES);
  });
});
