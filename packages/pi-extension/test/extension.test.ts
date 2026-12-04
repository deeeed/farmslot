import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createFarmslotPiExtension,
  MARK_PROMPT_GUIDELINE,
  type PiAgentEndEvent,
  type PiAgentStartEvent,
  type PiBeforeAgentStartEvent,
  type PiCommandOptions,
  type PiComponent,
  type PiContextEvent,
  type PiContextEventResult,
  type PiCustomMessageInput,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiFlagDefinition,
  type PiFooterFactory,
  type PiMessageUpdateEvent,
  type PiSendMessageOptions,
  type PiSessionCompactEvent,
  type PiSessionShutdownEvent,
  type PiSessionStartEvent,
  type PiSessionTreeEvent,
  type PiToolDefinition,
  type PiToolExecutionEndEvent,
  type PiToolExecutionStartEvent,
  type PiTurnEndEvent,
  type PiTurnStartEvent,
  type PiWidgetFactory,
  stripAnsi,
  SUBAGENT_FLAG_NAME,
  TASK_ANCHOR_CUSTOM_TYPE,
  TASK_ANCHOR_SECTION_KEY,
  TASK_DIR_FLAG_NAME,
  TASK_WIDGET_KEY,
  TASKS_ROOT_FLAG_NAME,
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
  emitSessionShutdown(event: PiSessionShutdownEvent, ctx: PiExtensionContext): Promise<void>;
  emitBeforeAgentStart(event: PiBeforeAgentStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitAgentStart(event: PiAgentStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitAgentEnd(event: PiAgentEndEvent, ctx: PiExtensionContext): Promise<void>;
  emitTurnStart(event: PiTurnStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitTurnEnd(event: PiTurnEndEvent, ctx: PiExtensionContext): Promise<void>;
  emitMessageUpdate(event: PiMessageUpdateEvent, ctx: PiExtensionContext): Promise<void>;
  emitToolExecutionStart(event: PiToolExecutionStartEvent, ctx: PiExtensionContext): Promise<void>;
  emitToolExecutionEnd(event: PiToolExecutionEndEvent, ctx: PiExtensionContext): Promise<void>;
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

  const handlersByEvent = new Map<
    string,
    Array<(event: unknown, ctx: PiExtensionContext) => unknown>
  >();

  const emit = async (eventName: string, event: unknown, ctx: PiExtensionContext) => {
    for (const h of handlersByEvent.get(eventName) ?? []) {
      await h(event, ctx);
    }
  };

  const api: PiExtensionAPI = {
    on(event: string, handler: (...args: never[]) => unknown) {
      const list = handlersByEvent.get(event) ?? [];
      list.push(handler as (event: unknown, ctx: PiExtensionContext) => unknown);
      handlersByEvent.set(event, list);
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
    emitSessionStart: (event, ctx) => emit('session_start', event, ctx),
    emitSessionShutdown: (event, ctx) => emit('session_shutdown', event, ctx),
    emitBeforeAgentStart: (event, ctx) => emit('before_agent_start', event, ctx),
    emitAgentStart: (event, ctx) => emit('agent_start', event, ctx),
    emitAgentEnd: (event, ctx) => emit('agent_end', event, ctx),
    emitTurnStart: (event, ctx) => emit('turn_start', event, ctx),
    emitTurnEnd: (event, ctx) => emit('turn_end', event, ctx),
    emitMessageUpdate: (event, ctx) => emit('message_update', event, ctx),
    emitToolExecutionStart: (event, ctx) => emit('tool_execution_start', event, ctx),
    emitToolExecutionEnd: (event, ctx) => emit('tool_execution_end', event, ctx),
    async emitContext(event, ctx) {
      let current = event.messages;
      let modified = false;
      for (const h of handlersByEvent.get('context') ?? []) {
        const res = (await h({ type: 'context', messages: current }, ctx)) as
          | PiContextEventResult
          | undefined;
        if (res?.messages) {
          current = res.messages;
          modified = true;
        }
      }
      return modified ? { messages: current } : undefined;
    },
    emitSessionCompact: (event, ctx) => emit('session_compact', event, ctx),
    emitSessionTree: (event, ctx) => emit('session_tree', event, ctx),
  };
}

describe('farmslotPiExtension wiring and hooks', () => {
  it('registers core tools by default and omits farmslot_explore unless opted in', async () => {
    const harness = createMockPiHarness();
    createFarmslotPiExtension({ env: {} })(harness.api);

    assert.equal(harness.tools.has('farmslot_task_status'), true);
    assert.equal(harness.tools.has('farmslot_mark'), true);
    assert.equal(harness.tools.get('farmslot_mark')?.promptGuidelines, undefined);
    assert.equal(harness.tools.has('farmslot_explore'), false);
    assert.equal(harness.flags.has(SUBAGENT_FLAG_NAME), true);
    assert.equal(harness.flags.has(TASK_DIR_FLAG_NAME), true);
    assert.equal(harness.flags.has(TASKS_ROOT_FLAG_NAME), true);
    assert.equal(harness.commands.has('farmslot-status'), true);
    assert.equal(harness.commands.has('farmslot-task'), true);
    assert.equal(harness.commands.has('farmslot-stats'), true);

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
      systemPromptOptions: { sections: {}, promptGuidelines: [] },
    };
    await harness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    assert.deepEqual(promptEvent.systemPromptOptions.promptGuidelines, []);

    // Trusted checkout injects the bounded task anchor and mark guideline on before_agent_start.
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
    assert.match(anchor, /prefer the farmslot_mark tool; never hand-edit SIGNAL\.json/);
    assert.deepEqual(promptEvent.systemPromptOptions.promptGuidelines, [MARK_PROMPT_GUIDELINE]);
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

    // Outside a task dir: clears section and mark guideline, injecting nothing.
    const ctxWithoutTask: PiExtensionContext = {
      cwd: repoWithoutTask,
      hasUI: true,
      isProjectTrusted: () => true,
      ui: { setStatus: (key, text) => statuses.push({ key, text }) },
    };
    await harness.emitBeforeAgentStart(promptEvent, ctxWithoutTask);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    assert.deepEqual(promptEvent.systemPromptOptions.promptGuidelines, []);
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
    assert.match(outResult.content[0].text, /FARMSLOT_TASK_DIR/);
    assert.match(outResult.content[0].text, /TASK_DIR/);
    assert.match(outResult.content[0].text, /FARMSLOT_TASKS_ROOT/);
    assert.match(outResult.content[0].text, /--farmslot-task-dir/);
    assert.match(outResult.content[0].text, /project\.json task_dir/);
    assert.match(outResult.content[0].text, /temp\/tasks/);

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

    // Tool execution: missing mark runners return a clean actionable error instead of ENOENT.
    const noRunnerHarness = createMockPiHarness();
    createFarmslotPiExtension({
      env: { PATH: '' },
      agentBinary: '/nonexistent/farmslot-agent',
      harnessBinary: '/nonexistent/mm-harness',
    })(noRunnerHarness.api);
    const missingRunnerRes = await noRunnerHarness.tools
      .get('farmslot_mark')!
      .execute('call-4', { subcommand: 'start' }, undefined, undefined, ctxWithTask);
    assert.equal(missingRunnerRes.isError, true);
    assert.match(
      missingRunnerRes.content[0].text,
      /No task mark runner found \(.*mark, farmslot-agent, or mm-harness\)/,
    );
    assert.doesNotMatch(missingRunnerRes.content[0].text, /ENOENT/);
  });

  it('mounts live footer, tracks streaming/tool telemetry, refreshes active task widget on farmslot_mark, and handles /farmslot-task & /farmslot-stats', async () => {
    const repo = makeTempDir('pi-ext-obs-ui-');
    const taskDir = path.join(repo, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Dogfood Pi Observability\n', 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '## Build\n- [x] 1. Add telemetry\n- [ ] 2. Wire footer and widget\n',
      'utf8',
    );
    const markShim = path.join(taskDir, 'mark');
    fs.writeFileSync(
      markShim,
      `#!/bin/sh
cat <<'EOF' > "${path.join(taskDir, 'CHECKLIST.md')}"
## Build
- [x] 1. Add telemetry
- [x] 2. Wire footer and widget
EOF
echo "Marked step 2"
`,
      { mode: 0o755 },
    );

    let nowMs = 5_000;
    const harness = createMockPiHarness();
    createFarmslotPiExtension({ env: {}, now: () => nowMs, uiRefreshIntervalMs: 60_000 })(
      harness.api,
    );

    let footerComponent: PiComponent | null = null;
    const widgets = new Map<string, PiWidgetFactory | string[] | undefined>();
    const notifications: Array<{ message: string; type?: string }> = [];
    const statuses = new Map<string, string>();
    let renderRequests = 0;

    const ctx: PiExtensionContext = {
      cwd: repo,
      hasUI: true,
      mode: 'tui',
      isProjectTrusted: () => true,
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      thinkingLevel: 'high',
      getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }),
      ui: {
        notify: (message, type) => notifications.push({ message, type }),
        setStatus: (key, text) => {
          if (text === undefined) statuses.delete(key);
          else statuses.set(key, text);
        },
        setWidget: (key, content) => {
          widgets.set(key, content);
        },
        setFooter: (factory: PiFooterFactory | undefined) => {
          footerComponent?.dispose?.();
          footerComponent = factory
            ? factory(
                {
                  requestRender: () => {
                    renderRequests += 1;
                  },
                },
                {},
                {
                  getGitBranch: () => 'feat/pi-extension-live-observability',
                  getExtensionStatuses: () => statuses,
                },
              )
            : null;
        },
      },
    };

    await harness.emitSessionStart({ type: 'session_start', reason: 'startup' }, ctx);
    assert.ok(footerComponent, 'Expected custom footer to be mounted on session_start');
    const initialWidget = widgets.get(TASK_WIDGET_KEY);
    assert.equal(typeof initialWidget, 'function', 'Expected active task widget on session_start');
    const initialWidgetLines = (initialWidget as PiWidgetFactory)({}, {}).render(90).map(stripAnsi);
    assert.match(initialWidgetLines[0], /Dogfood Pi Observability/);
    assert.match(initialWidgetLines[0], /1\/2/);
    assert.match(initialWidgetLines[1], /Next: #2 Wire footer and widget/);

    // Stream tokens + run an active tool.
    await harness.emitAgentStart({ type: 'agent_start' }, ctx);
    await harness.emitTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: nowMs }, ctx);
    nowMs += 600;
    await harness.emitMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'x'.repeat(80) },
      },
      ctx,
    );
    nowMs += 500;
    await harness.emitMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'y'.repeat(160) },
      },
      ctx,
    );
    await harness.emitToolExecutionStart(
      {
        type: 'tool_execution_start',
        toolCallId: 'edit-1',
        toolName: 'edit',
        args: { path: 'src/extension.ts' },
      },
      ctx,
    );
    nowMs += 2_100;

    const liveFooter = (footerComponent as PiComponent).render(130).map(stripAnsi);
    assert.equal(liveFooter.length, 2);
    assert.match(liveFooter[0], /claude-sonnet-4 \(high\)/);
    assert.match(liveFooter[0], /feat\/pi-extension-live-observability/);
    assert.match(liveFooter[0], /⏳ edit 2\.1s · \+1 file/);
    assert.match(liveFooter[0], /⚡ .* tok\/s · TTFT 0\.6s/);
    assert.match(liveFooter[1], /ctx 42% \(84k\/200k\)/);
    assert.ok(renderRequests > 0);

    // Complete tool and turn with exact usage & cost.
    await harness.emitToolExecutionEnd(
      {
        type: 'tool_execution_end',
        toolCallId: 'edit-1',
        toolName: 'edit',
        isError: false,
        durationMs: 2_100,
      },
      ctx,
    );
    await harness.emitTurnEnd(
      {
        type: 'turn_end',
        turnIndex: 0,
        message: {
          role: 'assistant',
          usage: {
            input: 12_000,
            output: 120,
            cacheRead: 88_000,
            cacheWrite: 0,
            cost: { total: 0.14 },
          },
        },
      },
      ctx,
    );
    await harness.emitAgentEnd({ type: 'agent_end' }, ctx);

    const idleFooter = (footerComponent as PiComponent).render(130).map(stripAnsi);
    assert.match(idleFooter[1], /cache 88% · \$0\.14/);

    // Execute farmslot_mark and confirm widget auto-refreshes to 2/2.
    const markTool = harness.tools.get('farmslot_mark');
    assert.ok(markTool);
    const markRes = await markTool.execute(
      'mark-1',
      { subcommand: 'step', step: 2 },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(markRes.isError, undefined);
    const refreshedWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    const refreshedLines = refreshedWidget({}, {}).render(90).map(stripAnsi);
    assert.match(refreshedLines[0], /2\/2/);
    assert.match(refreshedLines[1], /All checklist steps completed/);

    // /farmslot-task off hides widget; /farmslot-task on restores it.
    const taskCmd = harness.commands.get('farmslot-task');
    assert.ok(taskCmd);
    await taskCmd.handler('off', ctx);
    assert.equal(widgets.get(TASK_WIDGET_KEY), undefined);
    await taskCmd.handler('on', ctx);
    assert.equal(typeof widgets.get(TASK_WIDGET_KEY), 'function');
    await taskCmd.handler('bogus', ctx);
    assert.equal(notifications[notifications.length - 1]?.type, 'warning');

    // /farmslot-stats outputs crisp snapshot.
    const statsCmd = harness.commands.get('farmslot-stats');
    assert.ok(statsCmd);
    await statsCmd.handler('', ctx);
    const statsNotice = notifications[notifications.length - 1]?.message ?? '';
    assert.match(statsNotice, /Farmslot Pi Live Stats:/);
    assert.match(statsNotice, /cache=88%/);
    assert.match(statsNotice, /cost=\$0\.14/);
    assert.match(statsNotice, /Dogfood Pi Observability \(2\/2\)/);

    await harness.emitSessionShutdown({ type: 'session_shutdown', reason: 'quit' }, ctx);

    // After session_shutdown, rendering the disposed footer must not invoke stale ctx.getContextUsage().
    let staleUsageCalls = 0;
    ctx.getContextUsage = () => {
      staleUsageCalls += 1;
      return { tokens: 1, contextWindow: 100, percent: 1 };
    };
    assert.deepEqual((footerComponent as PiComponent).render(100), []);
    assert.equal(staleUsageCalls, 0);
  });

  it('is a strict UI no-op when FARMSLOT_PI_UI=0 or ctx.hasUI is false and reports disabled UI on /farmslot-task', async () => {
    const repo = makeTempDir('pi-ext-headless-');
    const taskDir = path.join(repo, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Headless Task\n', 'utf8');

    let uiCalls = 0;
    const notices: string[] = [];
    const harness = createMockPiHarness();
    createFarmslotPiExtension({ env: { FARMSLOT_PI_UI: '0' } })(harness.api);

    const ctx: PiExtensionContext = {
      cwd: repo,
      hasUI: true,
      mode: 'tui',
      isProjectTrusted: () => true,
      ui: {
        notify: (msg) => notices.push(msg),
        setStatus: () => {
          uiCalls += 1;
        },
        setWidget: () => {
          uiCalls += 1;
        },
        setFooter: () => {
          uiCalls += 1;
        },
      },
    };

    await harness.emitSessionStart({ type: 'session_start', reason: 'startup' }, ctx);
    await harness.emitTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: Date.now() }, ctx);
    await harness.emitTurnEnd({ type: 'turn_end', turnIndex: 0 }, ctx);
    assert.equal(uiCalls, 0);

    const taskCmd = harness.commands.get('farmslot-task');
    assert.ok(taskCmd);
    await taskCmd.handler('on', ctx);
    assert.equal(uiCalls, 0);
    assert.match(notices[notices.length - 1] ?? '', /disabled via FARMSLOT_PI_UI=0/);
  });

  it('supports /farmslot-task path <dir|clear>, --farmslot-task-dir, untrusted gating for temp/tasks & project.json, and farmslot_mark in nested temp/tasks', async () => {
    const repo = makeTempDir('pi-ext-configurable-');
    const nestedTaskA = path.join(repo, 'temp', 'tasks', 'fix', 'tat-4865');
    const customTaskB = path.join(repo, 'custom', 'work', 'feat', 'run-2');
    fs.mkdirSync(nestedTaskA, { recursive: true });
    fs.mkdirSync(customTaskB, { recursive: true });

    fs.writeFileSync(path.join(nestedTaskA, 'TASK.md'), '# TAT-4865 Nested Fix\n', 'utf8');
    fs.writeFileSync(
      path.join(nestedTaskA, 'CHECKLIST.md'),
      '## Fix\n- [ ] 1. Reproduce\n- [ ] 2. Patch\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(nestedTaskA, 'mark'),
      `#!/bin/sh
cat <<'EOF' > "${path.join(nestedTaskA, 'CHECKLIST.md')}"
## Fix
- [x] 1. Reproduce
- [ ] 2. Patch
EOF
echo "Marked nested step 1"
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(path.join(customTaskB, 'TASK.md'), '# Custom Project Config Task\n', 'utf8');
    fs.writeFileSync(
      path.join(customTaskB, 'CHECKLIST.md'),
      '## Build\n- [x] 1. Done\n- [ ] 2. Verify\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'project.json'),
      JSON.stringify({ task_dir: 'custom/work' }),
      'utf8',
    );

    const widgets = new Map<string, PiWidgetFactory | string[] | undefined>();
    const statuses = new Map<string, string>();
    const notifications: Array<{ message: string; type?: string }> = [];

    const makeCtx = (trusted: boolean): PiExtensionContext => ({
      cwd: repo,
      hasUI: true,
      mode: 'tui',
      isProjectTrusted: () => trusted,
      ui: {
        notify: (message, type) => notifications.push({ message, type }),
        setStatus: (key, text) => {
          if (text === undefined) statuses.delete(key);
          else statuses.set(key, text);
        },
        setWidget: (key, content) => {
          widgets.set(key, content);
        },
      },
    });

    // 1. Untrusted workspace MUST refuse project.json, temp/tasks, FARMSLOT_TASKS_ROOT, generic TASK_DIR,
    // and walking a tasks root via --farmslot-task-dir (both prompt injection AND farmslot_mark!).
    const untrustedHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: {} })(untrustedHarness.api);
    const untrustedCtx = makeCtx(false);
    const promptEvent: PiBeforeAgentStartEvent = {
      type: 'before_agent_start',
      messageType: 'user',
      systemPrompt: 'Base prompt',
      systemPromptOptions: { sections: {} },
    };
    await untrustedHarness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    assert.equal(widgets.get(TASK_WIDGET_KEY), undefined);

    const untrustedStatusTool = untrustedHarness.tools.get('farmslot_task_status');
    assert.ok(untrustedStatusTool);
    const untrustedStatusRes = await untrustedStatusTool.execute(
      'u-1',
      {},
      undefined,
      undefined,
      untrustedCtx,
    );
    assert.match(untrustedStatusRes.content[0].text, /No Farmslot task workspace/);

    // Global FARMSLOT_TASKS_ROOT=temp/tasks in an UNTRUSTED repo MUST NOT inject TASK.md or run ./mark!
    const untrustedRootsHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: { FARMSLOT_TASKS_ROOT: 'temp/tasks' } })(
      untrustedRootsHarness.api,
    );
    await untrustedRootsHarness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    const untrustedRootsMark = await untrustedRootsHarness.tools
      .get('farmslot_mark')!
      .execute('ur-mark', { subcommand: 'step', step: 1 }, undefined, undefined, untrustedCtx);
    assert.equal(untrustedRootsMark.isError, true);
    assert.match(untrustedRootsMark.content[0].text, /untrusted checkout/);

    // Generic TASK_DIR in an UNTRUSTED repo MUST NOT inject TASK.md or run ./mark!
    const untrustedTaskDirHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: { TASK_DIR: 'temp/tasks/fix/tat-4865' } })(
      untrustedTaskDirHarness.api,
    );
    await untrustedTaskDirHarness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);
    const untrustedTaskDirMark = await untrustedTaskDirHarness.tools
      .get('farmslot_mark')!
      .execute('utd-mark', { subcommand: 'step', step: 1 }, undefined, undefined, untrustedCtx);
    assert.equal(untrustedTaskDirMark.isError, true);
    assert.match(untrustedTaskDirMark.content[0].text, /untrusted checkout/);

    // Walking a tasks root via --farmslot-task-dir temp/tasks in an untrusted checkout MUST NOT bypass trust.
    untrustedHarness.flagValues.set(TASK_DIR_FLAG_NAME, 'temp/tasks');
    await untrustedHarness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.equal(promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY], undefined);

    // Explicit EXACT --farmslot-task-dir works even in an untrusted checkout.
    untrustedHarness.flagValues.set(TASK_DIR_FLAG_NAME, 'temp/tasks/fix/tat-4865');
    await untrustedHarness.emitBeforeAgentStart(promptEvent, untrustedCtx);
    assert.match(
      promptEvent.systemPromptOptions.sections[TASK_ANCHOR_SECTION_KEY] ?? '',
      /TAT-4865 Nested Fix/,
    );
    assert.equal(statuses.get('farmslot'), 'farmslot 0/2');

    // Explicit EXACT FARMSLOT_TASK_DIR also works in an untrusted checkout.
    const envHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: { FARMSLOT_TASK_DIR: 'temp/tasks/fix/tat-4865' } })(
      envHarness.api,
    );
    const envStatusRes = await envHarness.tools
      .get('farmslot_task_status')!
      .execute('e-1', {}, undefined, undefined, untrustedCtx);
    assert.match(envStatusRes.content[0].text, /TAT-4865 Nested Fix/);

    // 2. Trusted workspace discovers project.json task_dir first, then /farmslot-task path switches live to temp/tasks/fix/tat-4865.
    const trustedHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: {} })(trustedHarness.api);
    const trustedCtx = makeCtx(true);

    await trustedHarness.emitSessionStart({ type: 'session_start', reason: 'startup' }, trustedCtx);
    const initialWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    assert.equal(typeof initialWidget, 'function');
    assert.match(initialWidget({}, {}).render(90).map(stripAnsi)[0], /Custom Project Config Task/);
    assert.equal(statuses.get('farmslot'), 'farmslot 1/2');

    // Switch live with /farmslot-task path temp/tasks/fix/tat-4865
    const taskCmd = trustedHarness.commands.get('farmslot-task');
    assert.ok(taskCmd);
    await taskCmd.handler('path temp/tasks/fix/tat-4865', trustedCtx);
    const switchedWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    assert.match(switchedWidget({}, {}).render(90).map(stripAnsi)[0], /TAT-4865 Nested Fix/);
    assert.equal(statuses.get('farmslot'), 'farmslot 0/2');
    assert.match(notifications[notifications.length - 1]?.message ?? '', /Farmslot task bound to/);

    // farmslot_mark operates on the bound nested temp/tasks/fix/tat-4865 task and refreshes widget to 1/2.
    const markRes = await trustedHarness.tools
      .get('farmslot_mark')!
      .execute('m-1', { subcommand: 'step', step: 1 }, undefined, undefined, trustedCtx);
    assert.equal(markRes.isError, undefined, markRes.content[0].text);
    assert.match(markRes.content[0].text, /Marked nested step 1/);
    const afterMarkWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    assert.match(afterMarkWidget({}, {}).render(90).map(stripAnsi)[0], /1\/2/);
    assert.equal(statuses.get('farmslot'), 'farmslot 1/2');

    // /farmslot-task path clear returns to auto-discovery (project.json -> Custom Project Config Task).
    await taskCmd.handler('path clear', trustedCtx);
    const clearedWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    assert.match(clearedWidget({}, {}).render(90).map(stripAnsi)[0], /Custom Project Config Task/);
    assert.match(
      notifications[notifications.length - 1]?.message ?? '',
      /Cleared manual Farmslot task path/,
    );

    // /farmslot-task path ~/... expands tilde using HOME and binds cleanly even before project trust.
    const fakeHome = makeTempDir('pi-ext-cmd-home-');
    const homeTask = path.join(fakeHome, 'my-home-task');
    fs.mkdirSync(homeTask, { recursive: true });
    fs.writeFileSync(path.join(homeTask, 'TASK.md'), '# Tilde Bound Task\n', 'utf8');
    const tildeHarness = createMockPiHarness();
    createFarmslotPiExtension({ env: { HOME: fakeHome } })(tildeHarness.api);
    await tildeHarness.commands.get('farmslot-task')!.handler('path ~/my-home-task', untrustedCtx);
    const tildeWidget = widgets.get(TASK_WIDGET_KEY) as PiWidgetFactory;
    assert.match(tildeWidget({}, {}).render(90).map(stripAnsi)[0], /Tilde Bound Task/);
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
    for (const expectedCommand of ['farmslot-status', 'farmslot-task', 'farmslot-stats']) {
      assert.ok(
        commandList.some((cmd) => cmd.name === expectedCommand),
        `Expected ${expectedCommand} command to be registered by live pi runtime, got: ${JSON.stringify(commandList)}`,
      );
    }

    const stateResp = responses.find((r) => r.command === 'get_state');
    assert.ok(stateResp?.success, 'Expected successful get_state response');

    // Also smoke-test loading dist/index.js directly with `-e` so both entrypoints load cleanly.
    const indexEntry = path.join(packageRoot, 'dist', 'index.js');
    if (fs.existsSync(indexEntry)) {
      const indexRpc = spawnSync(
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
          indexEntry,
        ],
        {
          input: '{"type":"get_commands"}\n',
          encoding: 'utf8',
          shell: false,
          timeout: 15_000,
          env: minimalEnv,
        },
      );
      assert.equal(indexRpc.status, 0, `dist/index.js pi rpc failed: ${indexRpc.stderr}`);
    }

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
