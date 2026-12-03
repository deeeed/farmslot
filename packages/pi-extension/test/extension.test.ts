import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createFarmslotPiExtension,
  type PiBeforeAgentStartEvent,
  type PiCommandOptions,
  type PiContextEvent,
  type PiContextEventResult,
  type PiCustomMessageInput,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiFlagDefinition,
  type PiSendMessageOptions,
  type PiSessionCompactEvent,
  type PiSessionStartEvent,
  type PiSessionTreeEvent,
  type PiToolDefinition,
  SUBAGENT_FLAG_NAME,
  TASK_ANCHOR_CUSTOM_TYPE,
  TASK_ANCHOR_SECTION_KEY,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockPiHarness {
  api: PiExtensionAPI;
  tools: Map<string, PiToolDefinition>;
  commands: Map<string, PiCommandOptions>;
  flags: Map<string, PiFlagDefinition>;
  flagValues: Map<string, boolean | string>;
  sentMessages: Array<{ message: PiCustomMessageInput; options?: PiSendMessageOptions }>;
  emitSessionStart(event: PiSessionStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitBeforeAgentStart(event: PiBeforeAgentStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitContext(event: PiContextEvent, ctx: PiExtensionContext): Promise<PiContextEventResult | void>;
  emitSessionCompact(event: PiSessionCompactEvent, ctx: PiExtensionContext): Promise<void>;
  emitSessionTree(event: PiSessionTreeEvent, ctx: PiExtensionContext): Promise<void>;
}

function createMockPiHarness(): MockPiHarness {
  const tools = new Map<string, PiToolDefinition>();
  const commands = new Map<string, PiCommandOptions>();
  const flags = new Map<string, PiFlagDefinition>();
  const flagValues = new Map<string, boolean | string>();
  const sentMessages: Array<{ message: PiCustomMessageInput; options?: PiSendMessageOptions }> = [];

  const sessionStartHandlers: Array<
    (event: PiSessionStartEvent, ctx: PiExtensionContext) => Promise<void> | void
  > = [];
  const beforeAgentStartHandlers: Array<
    (event: PiBeforeAgentStartEvent, ctx: PiExtensionContext) => Promise<unknown> | unknown
  > = [];
  const contextHandlers: Array<
    (
      event: PiContextEvent,
      ctx: PiExtensionContext,
    ) => Promise<PiContextEventResult | void> | PiContextEventResult | void
  > = [];
  const sessionCompactHandlers: Array<
    (event: PiSessionCompactEvent, ctx: PiExtensionContext) => Promise<void> | void
  > = [];
  const sessionTreeHandlers: Array<
    (event: PiSessionTreeEvent, ctx: PiExtensionContext) => Promise<void> | void
  > = [];

  const api: PiExtensionAPI = {
    on(event: string, handler: (...args: never[]) => unknown) {
      if (event === 'session_start') {
        sessionStartHandlers.push(
          handler as (e: PiSessionStartEvent, ctx: PiExtensionContext) => Promise<void> | void,
        );
      } else if (event === 'before_agent_start') {
        beforeAgentStartHandlers.push(
          handler as (
            e: PiBeforeAgentStartEvent,
            ctx: PiExtensionContext,
          ) => Promise<unknown> | unknown,
        );
      } else if (event === 'context') {
        contextHandlers.push(
          handler as (
            e: PiContextEvent,
            ctx: PiExtensionContext,
          ) => Promise<PiContextEventResult | void> | PiContextEventResult | void,
        );
      } else if (event === 'session_compact') {
        sessionCompactHandlers.push(
          handler as (e: PiSessionCompactEvent, ctx: PiExtensionContext) => Promise<void> | void,
        );
      } else if (event === 'session_tree') {
        sessionTreeHandlers.push(
          handler as (e: PiSessionTreeEvent, ctx: PiExtensionContext) => Promise<void> | void,
        );
      }
    },
    registerTool(tool) {
      tools.set(tool.name, tool as PiToolDefinition);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerFlag(name, options) {
      flags.set(name, options);
      if (options.default !== undefined && !flagValues.has(name)) {
        flagValues.set(name, options.default);
      }
    },
    getFlag(name) {
      return flagValues.get(name);
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };

  return {
    api,
    tools,
    commands,
    flags,
    flagValues,
    sentMessages,
    async emitSessionStart(event, ctx) {
      for (const h of sessionStartHandlers) await h(event, ctx);
    },
    async emitBeforeAgentStart(event, ctx) {
      for (const h of beforeAgentStartHandlers) await h(event, ctx);
    },
    async emitContext(event, ctx) {
      let current = event.messages;
      let modified = false;
      for (const h of contextHandlers) {
        const res = await h({ type: 'context', messages: current }, ctx);
        if (res?.messages) {
          current = res.messages;
          modified = true;
        }
      }
      return modified ? { messages: current } : undefined;
    },
    async emitSessionCompact(event, ctx) {
      for (const h of sessionCompactHandlers) await h(event, ctx);
    },
    async emitSessionTree(event, ctx) {
      for (const h of sessionTreeHandlers) await h(event, ctx);
    },
  };
}

describe('farmslotPiExtension wiring and hooks', () => {
  it('registers core tools by default and omits farmslot_explore unless opted in', async () => {
    const harness = createMockPiHarness();
    createFarmslotPiExtension({ env: {} })(harness.api);

    assert.equal(harness.tools.has('farmslot_task_status'), true);
    assert.equal(harness.tools.has('farmslot_mark'), true);
    assert.equal(harness.tools.has('farmslot_explore'), false);
    assert.equal(harness.flags.has(SUBAGENT_FLAG_NAME), true);
    assert.equal(harness.commands.has('farmslot-status'), true);

    // Passing --farmslot-subagent activates farmslot_explore on session_start.
    harness.flagValues.set(SUBAGENT_FLAG_NAME, true);
    await harness.emitSessionStart(
      { type: 'session_start', reason: 'startup' },
      { cwd: makeTempDir('pi-ext-flag-') },
    );
    assert.equal(harness.tools.has('farmslot_explore'), true);
  });

  it('registers farmslot_explore immediately when FARMSLOT_PI_SUBAGENT=1 (depth 0) but never at depth >= 1', () => {
    const optedIn = createMockPiHarness();
    createFarmslotPiExtension({ env: { FARMSLOT_PI_SUBAGENT: '1' } })(optedIn.api);
    assert.equal(optedIn.tools.has('farmslot_explore'), true);

    const nested = createMockPiHarness();
    createFarmslotPiExtension({
      env: { FARMSLOT_PI_SUBAGENT: '1', FARMSLOT_PI_SUBAGENT_DEPTH: '1' },
    })(nested.api);
    assert.equal(nested.tools.has('farmslot_explore'), false);
  });

  it('injects bounded task anchor only when trusted, refreshes immediately before next post-compaction model request, and no-ops outside task dir', async () => {
    const repoWithTask = makeTempDir('pi-ext-wired-task-');
    const taskDir = path.join(repoWithTask, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Add pi extension\n', 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '## Build\n- [x] 1. Scaffold\n- [ ] 2. Implement tools\n',
      'utf8',
    );

    const repoWithoutTask = makeTempDir('pi-ext-wired-empty-');
    const statuses: Array<{ key: string; text: string | undefined }> = [];

    const harness = createMockPiHarness();
    createFarmslotPiExtension({ env: {} })(harness.api);

    // Untrusted checkout MUST NOT inject auto-discovered .task files into the system prompt.
    const untrustedCtx: PiExtensionContext = {
      cwd: repoWithTask,
      hasUI: true,
      isProjectTrusted: () => false,
      ui: { setStatus: (key, text) => statuses.push({ key, text }) },
    };
    const promptEvent: PiBeforeAgentStartEvent = {
      type: 'before_agent_start',
      messageType: 'user',
      systemPrompt: 'Base prompt',
      systemPromptOptions: { sections: {} },
    };
    await harness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);

    // Trusted checkout injects the bounded task anchor on before_agent_start.
    const ctxWithTask: PiExtensionContext = {
      cwd: repoWithTask,
      hasUI: true,
      isProjectTrusted: () => true,
      ui: { setStatus: (key, text) => statuses.push({ key, text }) },
    };

    await harness.emitBeforeAgentStart(promptEvent, ctxWithTask);
    const anchor = promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY];
    assert.ok(anchor);
    assert.ok(Buffer.byteLength(anchor, 'utf8') < 2048);
    assert.match(anchor, /Add pi extension/);
    assert.match(anchor, /#2 Implement tools/);
    assert.equal(statuses[statuses.length - 1]?.text, 'farmslot 1/2');

    // Compaction followed by immediate `context` hook injects the refreshed anchor BEFORE the next LLM request.
    await harness.emitSessionCompact(
      { type: 'session_compact', fromExtension: false, reason: 'threshold', willRetry: true },
      ctxWithTask,
    );
    // Simulate step 2 completing before the post-compaction model request runs.
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '## Build\n- [x] 1. Scaffold\n- [x] 2. Implement tools\n',
      'utf8',
    );
    const compactedContext = await harness.emitContext(
      { type: 'context', messages: [{ role: 'compactionSummary', content: 'Summary' }] },
      ctxWithTask,
    );
    assert.ok(compactedContext?.messages);
    assert.equal(compactedContext.messages.length, 2);
    const injected = compactedContext.messages[1];
    assert.equal(injected.customType, TASK_ANCHOR_CUSTOM_TYPE);
    assert.match(String(injected.content), /checklist=2\/2/);

    // Subsequent `context` calls without another compaction/tree event do not duplicate the anchor.
    const nextContext = await harness.emitContext(
      { type: 'context', messages: [{ role: 'user', content: 'Continue' }] },
      ctxWithTask,
    );
    assert.equal(nextContext, undefined);

    // Tree navigation also refreshes on the very next `context` call.
    await harness.emitSessionTree(
      { type: 'session_tree', newLeafId: 'leaf-1', oldLeafId: 'leaf-0' },
      ctxWithTask,
    );
    const treeContext = await harness.emitContext(
      { type: 'context', messages: [{ role: 'branchSummary', content: 'Branch' }] },
      ctxWithTask,
    );
    assert.ok(treeContext?.messages);
    assert.equal(treeContext.messages[1]?.customType, TASK_ANCHOR_CUSTOM_TYPE);

    // Outside a task dir: clears section and injects nothing.
    const ctxWithoutTask: PiExtensionContext = {
      cwd: repoWithoutTask,
      hasUI: true,
      isProjectTrusted: () => true,
      ui: { setStatus: (key, text) => statuses.push({ key, text }) },
    };
    await harness.emitBeforeAgentStart(promptEvent, ctxWithoutTask);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    assert.equal(statuses[statuses.length - 1]?.text, undefined);

    await harness.emitSessionCompact(
      { type: 'session_compact', fromExtension: false, reason: 'manual', willRetry: false },
      ctxWithoutTask,
    );
    assert.equal(
      await harness.emitContext({ type: 'context', messages: [] }, ctxWithoutTask),
      undefined,
    );

    // Tool execution: farmslot_task_status returns structured JSON inside task dir and clean no-op outside.
    const statusTool = harness.tools.get('farmslot_task_status');
    assert.ok(statusTool);
    const inResult = await statusTool.execute('call-1', {}, undefined, undefined, ctxWithTask);
    assert.equal(inResult.isError, undefined);
    assert.match(inResult.content[0].text, /"inTaskWorkspace": true/);

    const outResult = await statusTool.execute('call-2', {}, undefined, undefined, ctxWithoutTask);
    assert.equal(outResult.isError, undefined);
    assert.match(outResult.content[0].text, /No Farmslot task workspace/);

    // Tool execution: farmslot_mark refuses shell injection cleanly with isError=true.
    const markTool = harness.tools.get('farmslot_mark');
    assert.ok(markTool);
    const badMark = await markTool.execute(
      'call-3',
      { subcommand: 'step; rm -rf /' },
      undefined,
      undefined,
      ctxWithTask,
    );
    assert.equal(badMark.isError, true);
    assert.match(badMark.content[0].text, /Unsupported mark subcommand/);
  });

  it('loads cleanly in the live installed pi CLI over credential-free offline RPC when pi is available', (t) => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const distEntry = path.join(packageRoot, 'dist', 'extension.js');
    const guardEntry = path.join(packageRoot, 'dist', 'explore-guard.js');
    if (!fs.existsSync(distEntry) || !fs.existsSync(guardEntry)) {
      t.skip('dist/extension.js or dist/explore-guard.js not built yet');
      return;
    }

    const piCheck = spawnSync('pi', ['--version'], { encoding: 'utf8', shell: false });
    if (piCheck.error || piCheck.status !== 0) {
      t.skip('pi CLI not installed in this environment');
      return;
    }

    const piTmpDir = makeTempDir('pi-ext-rpc-tmp-');
    const piAgentDir = makeTempDir('pi-ext-rpc-agent-');

    // Provide an offline fixture model so the smoke test passes with ZERO provider credentials in env.
    fs.writeFileSync(
      path.join(piAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'offline-fixture': {
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: 'offline-fixture-key',
            api: 'openai-completions',
            models: [{ id: 'fixture-model', name: 'Fixture Model' }],
          },
        },
      }),
      'utf8',
    );

    const minimalEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: piAgentDir,
      TMPDIR: piTmpDir,
      PI_OFFLINE: '1',
    };

    const rpc = spawnSync(
      'pi',
      [
        '--mode',
        'rpc',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '--no-mcp',
        '--no-context-files',
        '--no-session',
        '--offline',
        '--agent-dir',
        piAgentDir,
        '--provider',
        'offline-fixture',
        '--model',
        'fixture-model',
        '-e',
        distEntry,
      ],
      {
        input: '{"type":"get_commands"}\n{"type":"get_state"}\n',
        encoding: 'utf8',
        shell: false,
        timeout: 15_000,
        env: minimalEnv,
      },
    );

    assert.equal(rpc.status, 0, `pi rpc failed: ${rpc.stderr}`);
    const responses = rpc.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { command?: string; success?: boolean; data?: unknown });

    const commandsResp = responses.find((r) => r.command === 'get_commands');
    assert.ok(
      commandsResp?.success,
      `Expected successful get_commands response, got: ${rpc.stdout}`,
    );
    const commandList =
      (commandsResp.data as { commands?: Array<{ name?: string }> } | undefined)?.commands ?? [];
    assert.ok(
      commandList.some((cmd) => cmd.name === 'farmslot-status'),
      `Expected farmslot-status command to be registered by live pi runtime, got: ${JSON.stringify(commandList)}`,
    );

    const stateResp = responses.find((r) => r.command === 'get_state');
    assert.ok(stateResp?.success, 'Expected successful get_state response');

    // Also smoke-test that the in-process explore-guard extension loads cleanly under `--no-extensions -e`.
    const guardRpc = spawnSync(
      'pi',
      [
        '--mode',
        'rpc',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '--no-mcp',
        '--no-context-files',
        '--no-session',
        '--offline',
        '--agent-dir',
        piAgentDir,
        '--provider',
        'offline-fixture',
        '--model',
        'fixture-model',
        '-e',
        guardEntry,
      ],
      {
        input: '{"type":"get_state"}\n',
        encoding: 'utf8',
        shell: false,
        timeout: 15_000,
        env: minimalEnv,
      },
    );
    assert.equal(guardRpc.status, 0, `explore-guard pi rpc failed: ${guardRpc.stderr}`);
  });
});
