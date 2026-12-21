import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { visibleWidth as piTuiVisibleWidth } from '@earendil-works/pi-tui';

import {
  canRenderObservabilityUi,
  formatCompactTokens,
  formatStatsSnapshot,
  isObservabilityUiEnabled,
  type LiveTelemetrySnapshot,
  LiveTelemetryTracker,
  ObservabilityUiController,
  type PiComponent,
  type PiExtensionContext,
  type PiExtensionUIContext,
  type PiFooterFactory,
  type PiTheme,
  type PiWidgetFactory,
  renderFooterLines,
  renderTaskWidgetLines,
  rolloverThemeColor,
  sanitizeInline,
  stripAnsi,
  TASK_WIDGET_KEY,
  type TaskWorkspaceSnapshot,
  truncateToWidth,
  visibleWidth,
} from '../src/index.js';

const ANSI_THEME: PiTheme = {
  fg(color, text) {
    const code =
      color === 'error'
        ? '31'
        : color === 'warning'
          ? '33'
          : color === 'success'
            ? '32'
            : color === 'accent'
              ? '36'
              : '90';
    return `\x1b[${code}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

function sampleTelemetry(overrides: Partial<LiveTelemetrySnapshot> = {}): LiveTelemetrySnapshot {
  return {
    isStreaming: true,
    isAgentActive: true,
    turnCount: 2,
    liveTokensPerSec: 84.2,
    turnAvgTokensPerSec: 79.5,
    lastTurnTokensPerSec: 71.0,
    rateIsExact: false,
    ttftMs: 600,
    turnElapsedMs: 2_300,
    turnOutputTokens: 160,
    cacheHitPercent: 88,
    sessionUsage: {
      input: 12_000,
      output: 950,
      cacheRead: 88_000,
      cacheWrite: 0,
      costUsd: 0.14,
      quotedCostUsd: 0,
    },
    context: {
      tokens: 84_000,
      contextWindow: 200_000,
      percent: 42,
      tone: 'normal',
    },
    activeTools: [
      {
        toolCallId: 'tool-1',
        toolName: 'bash',
        startedAt: 1_000,
        elapsedMs: 4_200,
        targetPath: null,
      },
    ],
    completedToolCalls: 4,
    failedToolCalls: 0,
    lastCompletedTool: null,
    touchedFiles: ['src/telemetry.ts', 'src/observability-ui.ts'],
    modelId: 'claude-sonnet-4',
    provider: 'anthropic',
    thinkingLevel: 'medium',
    ...overrides,
  };
}

function sampleTask(overrides: Partial<TaskWorkspaceSnapshot> = {}): TaskWorkspaceSnapshot {
  return {
    taskDir: '/tmp/repo/.task',
    taskDirSource: 'cwd-dot-task',
    taskDirResolutionMode: 'discovered',
    title: 'Implement Pi Live Observability',
    taskHeaderLines: ['Add live footer and task widget'],
    checklistFile: 'CHECKLIST.md',
    checklistError: null,
    totalSteps: 7,
    completedSteps: 3,
    activePhase: 'Implementation',
    activeStep: {
      number: 4,
      label: 'Wire live footer and active task widget into extension lifecycle',
      phase: 'Implementation',
    },
    remainingSteps: [
      { number: 4, label: 'Wire live footer and active task widget into extension lifecycle' },
      { number: 5, label: 'Add unit tests and run live pi smoke validation' },
    ],
    progress: {
      status: 'in_progress',
      phase: 'Implementation',
      step: 4,
      completedSteps: 3,
      totalSteps: 7,
      summary: null,
    },
    signal: {
      file: 'SIGNAL.json',
      status: 'in_progress',
      phase: 'Implementation',
      step: 3,
      reason: 'Completed LiveTelemetryTracker',
      role: null,
      timestamp: '2026-12-03T22:00:00Z',
    },
    markPath: '/tmp/repo/.task/mark',
    markInvocationHint: '/tmp/repo/.task/mark <step|complete|blocked>',
    ...overrides,
  };
}

describe('ANSI-aware width and truncation helpers', () => {
  it('measures visible width ignoring ANSI codes and accounting for wide symbols', () => {
    const styled = ANSI_THEME.fg!('success', '⚡ 84.2 tok/s');
    assert.equal(stripAnsi(styled), '⚡ 84.2 tok/s');
    // ⚡ is 2 cells wide + 11 ASCII chars = 13 cells.
    assert.equal(visibleWidth(styled), 13);
  });

  it('truncates ANSI-styled lines without ever exceeding maxWidth', () => {
    const styled = `${ANSI_THEME.fg!('warning', 'ctx 72% (144k/200k)')} · ${ANSI_THEME.fg!('accent', '⏳ bash 4.2s · +2 files')}`;
    for (const width of [1, 4, 10, 18, 25, 40, 80]) {
      const truncated = truncateToWidth(styled, width);
      assert.ok(
        visibleWidth(truncated) <= width,
        `width=${width} overflowed with visibleWidth=${visibleWidth(truncated)}: ${JSON.stringify(stripAnsi(truncated))}`,
      );
      assert.equal(visibleWidth(truncated), piTuiVisibleWidth(truncated));
    }
  });

  it('matches pi-tui visibleWidth exactly on VS16 emojis, symbols, and CJK across widths 40, 80, and 120', () => {
    const emojiTask = sampleTask({
      title: '✅ Ship ⭐ Pi ☕ Live ❤️ Observability 日本語タスク進捗',
      activePhase: '❌ Verify ⚡ ⏳ 漢字',
      activeStep: {
        number: 1,
        label: '✅ Check ❌ ⭐ ☕ ❤️ ⚡ ⏳ 日本語テスト項目を検証する',
        phase: '❌ Verify',
      },
      signal: {
        file: 'SIGNAL.json',
        status: 'in_progress',
        phase: 'Verify',
        step: 1,
        reason: '⭐ Passed ✅ ☕ ❤️ テスト完了',
        role: null,
        timestamp: null,
      },
    });
    const emojiTelemetry = sampleTelemetry({
      modelId: 'claude-sonnet-4',
      activeTools: [
        {
          toolCallId: 't1',
          toolName: 'bash',
          startedAt: 0,
          elapsedMs: 1_200,
          targetPath: null,
        },
      ],
    });
    const emojiStatuses = new Map([['emoji', '✅ ⭐ ☕ ❤️ 日本語']]);

    for (const width of [40, 80, 120]) {
      const footerLines = renderFooterLines({
        width,
        telemetry: emojiTelemetry,
        gitBranch: 'feat/⭐-❤️-日本語',
        extensionStatuses: emojiStatuses,
        theme: ANSI_THEME,
      });
      for (const line of footerLines) {
        assert.ok(
          piTuiVisibleWidth(line) <= width,
          `Footer overflowed pi-tui width=${width}: got ${piTuiVisibleWidth(line)} for ${JSON.stringify(stripAnsi(line))}`,
        );
      }

      const widgetLines = renderTaskWidgetLines(emojiTask, width, ANSI_THEME);
      for (const line of widgetLines) {
        assert.ok(
          piTuiVisibleWidth(line) <= width,
          `Widget overflowed pi-tui width=${width}: got ${piTuiVisibleWidth(line)} for ${JSON.stringify(stripAnsi(line))}`,
        );
      }
    }
  });

  it('strips ANSI CSI/OSC escapes and C0/C1 control characters from untrusted repo text', () => {
    assert.equal(
      sanitizeInline('Title \x1b]0;pwned\x07 \x1b[2J\x1b[31mred\x1b[0m\x07\x08\x00\x9b31m ok'),
      'Title red 31m ok',
    );

    const maliciousTask = sampleTask({
      title: 'Task \x1b]0;hijack-title\x07\x1b[2J\x08clean',
      activePhase: 'Build\x07',
      activeStep: {
        number: 2,
        label: 'Run \x1b[31mchecks\x08\x07',
        phase: 'Build',
      },
      signal: {
        file: 'SIGNAL.json',
        status: 'in_progress\x07',
        phase: 'Build',
        step: 1,
        reason: 'Note \x1b]52;c;ZGF0YQ==\x07\x1b[1Aok',
        role: null,
        timestamp: null,
      },
    });

    const unstyledFooter = renderFooterLines({
      width: 100,
      telemetry: sampleTelemetry(),
      gitBranch: 'feat/\x1b]0;bad\x07branch\x08',
      extensionStatuses: new Map([['ext', '\x1b[2Jstatus\x07']]),
      theme: {},
    });
    const unstyledWidget = renderTaskWidgetLines(maliciousTask, 100, {});

    for (const line of [...unstyledFooter, ...unstyledWidget]) {
      assert.doesNotMatch(
        line,
        /[\x00-\x1f\x7f-\x9f]/,
        `Control or escape sequence leaked into rendered line: ${JSON.stringify(line)}`,
      );
    }
  });

  it('rounds compact token thresholds cleanly without 10.0k or 1000k glitches', () => {
    assert.equal(formatCompactTokens(0), '0');
    assert.equal(formatCompactTokens(999), '999');
    assert.equal(formatCompactTokens(1_000), '1.0k');
    assert.equal(formatCompactTokens(9_949), '9.9k');
    assert.equal(formatCompactTokens(9_950), '10k');
    assert.equal(formatCompactTokens(9_999), '10k');
    assert.equal(formatCompactTokens(999_499), '999k');
    assert.equal(formatCompactTokens(999_500), '1.0M');
    assert.equal(formatCompactTokens(999_999), '1.0M');
    assert.equal(formatCompactTokens(9_949_999), '9.9M');
    assert.equal(formatCompactTokens(9_950_000), '10M');
  });
});

describe('Live telemetry footer and rollover colors', () => {
  it('renders model, branch, live tok/s, TTFT, context/cache/cost, active tool badge, and extension statuses at wide width', () => {
    const lines = renderFooterLines({
      width: 120,
      telemetry: sampleTelemetry(),
      gitBranch: 'feat/pi-observability',
      extensionStatuses: new Map([
        ['farmslot', 'farmslot 3/7 (in_progress)'],
        ['other', 'lint ok'],
      ]),
      theme: ANSI_THEME,
    });

    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 120, `Line overflowed 120 cols: ${visibleWidth(line)}`);
    }

    const plain1 = stripAnsi(lines[0]);
    const plain2 = stripAnsi(lines[1]);

    assert.match(plain1, /claude-sonnet-4 \(medium\)/);
    assert.match(plain1, /\(feat\/pi-observability\)/);
    assert.match(plain1, /⏳ bash 4\.2s · \+2 files/);
    assert.match(plain1, /⚡ 84\.2 tok\/s · TTFT 0\.6s/);

    assert.match(plain2, /ctx 42% \(84k\/200k\)/);
    assert.match(plain2, /cache 88%/);
    assert.match(plain2, /\$0\.14/);
    assert.match(plain2, /farmslot 3\/7 \(in_progress\)/);
    assert.match(plain2, /lint ok/);
  });

  it('marks a session cost Pi only quoted', () => {
    const { sessionUsage } = sampleTelemetry();
    const lines = renderFooterLines({
      width: 120,
      telemetry: sampleTelemetry({ sessionUsage: { ...sessionUsage, quotedCostUsd: 0.02 } }),
      gitBranch: 'main',
      extensionStatuses: new Map(),
      theme: ANSI_THEME,
    });
    assert.match(stripAnsi(lines[1]), /~\$0\.14/);
  });

  it('never overflows narrow terminal widths', () => {
    const telemetry = sampleTelemetry();
    const statuses = new Map([['farmslot', 'farmslot 3/7 (in_progress)']]);

    for (const width of [20, 32, 48, 60, 80]) {
      const lines = renderFooterLines({
        width,
        telemetry,
        gitBranch: 'feat/very-long-branch-name-for-testing-truncation',
        extensionStatuses: statuses,
        theme: ANSI_THEME,
      });
      assert.equal(lines.length, 2);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `Footer line overflowed width=${width}: visibleWidth=${visibleWidth(line)} (${stripAnsi(line)})`,
        );
      }
    }
  });

  it('applies rollover tone colors for normal (<65%), warn (>=65%), and critical (>=80%)', () => {
    assert.equal(rolloverThemeColor('normal'), 'muted');
    assert.equal(rolloverThemeColor('warn'), 'warning');
    assert.equal(rolloverThemeColor('critical'), 'error');

    const warnLines = renderFooterLines({
      width: 100,
      telemetry: sampleTelemetry({
        isStreaming: false,
        activeTools: [],
        context: { tokens: 140_000, contextWindow: 200_000, percent: 70, tone: 'warn' },
      }),
      gitBranch: 'main',
      extensionStatuses: new Map(),
      theme: ANSI_THEME,
    });
    // ANSI yellow (\x1b[33m) for warn threshold.
    assert.match(warnLines[1], /\x1b\[33mctx 70% \(140k\/200k\)\x1b\[0m/);
    // Idle shows last turn tok/s without lightning bolt.
    assert.match(stripAnsi(warnLines[0]), /71\.0 tok\/s · TTFT 0\.6s/);
    assert.doesNotMatch(stripAnsi(warnLines[0]), /⚡/);

    const criticalLines = renderFooterLines({
      width: 100,
      telemetry: sampleTelemetry({
        isStreaming: false,
        activeTools: [],
        context: { tokens: 170_000, contextWindow: 200_000, percent: 85, tone: 'critical' },
      }),
      gitBranch: 'main',
      extensionStatuses: new Map(),
      theme: ANSI_THEME,
    });
    // ANSI red (\x1b[31m) for critical threshold.
    assert.match(criticalLines[1], /\x1b\[31mctx 85% \(170k\/200k\)\x1b\[0m/);
  });
});

describe('Active task widget and headless/opt-out safety', () => {
  it('renders a compact 2-5 line panel respecting terminal width', () => {
    const task = sampleTask();
    for (const width of [40, 80, 120]) {
      const lines = renderTaskWidgetLines(task, width, ANSI_THEME);
      assert.ok(lines.length >= 2 && lines.length <= 5, `Expected 2-5 lines, got ${lines.length}`);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `Widget line overflowed width=${width}: ${visibleWidth(line)}`,
        );
      }
    }

    const widePlain = renderTaskWidgetLines(task, 100, ANSI_THEME).map(stripAnsi);
    assert.match(widePlain[0], /Implement Pi Live Observability/);
    assert.match(widePlain[0], /3\/7/);
    assert.match(widePlain[1], /Next: #4 Wire live footer/);
    assert.match(widePlain[2], /Then: #5 Add unit tests/);
    assert.match(widePlain[3], /Signal: in_progress: Completed LiveTelemetryTracker/);
  });

  it('respects FARMSLOT_PI_UI=0 and headless/non-TUI contexts as strict no-ops', () => {
    assert.equal(isObservabilityUiEnabled({}), true);
    assert.equal(isObservabilityUiEnabled({ FARMSLOT_PI_UI: '1' }), true);
    assert.equal(isObservabilityUiEnabled({ FARMSLOT_PI_UI: '0' }), false);
    assert.equal(isObservabilityUiEnabled({ FARMSLOT_PI_UI: 'false' }), false);
    assert.equal(isObservabilityUiEnabled({ FARMSLOT_PI_UI: 'off' }), false);

    assert.equal(canRenderObservabilityUi({ cwd: '/tmp', hasUI: false }), false);
    assert.equal(canRenderObservabilityUi({ cwd: '/tmp', hasUI: true, mode: 'rpc' }), false);
    assert.equal(canRenderObservabilityUi({ cwd: '/tmp', hasUI: true, mode: 'print' }), false);
    assert.equal(canRenderObservabilityUi({ cwd: '/tmp', hasUI: true, mode: 'tui' }), true);
    assert.equal(
      canRenderObservabilityUi({ cwd: '/tmp', hasUI: true, mode: 'tui' }, { FARMSLOT_PI_UI: '0' }),
      false,
    );

    let footerCalls = 0;
    let widgetCalls = 0;
    const tracker = new LiveTelemetryTracker();
    const controller = new ObservabilityUiController({
      tracker,
      getEnv: () => ({ FARMSLOT_PI_UI: '0' }),
    });

    const ctx: PiExtensionContext = {
      cwd: '/tmp',
      hasUI: true,
      mode: 'tui',
      ui: {
        setFooter: () => {
          footerCalls += 1;
        },
        setWidget: () => {
          widgetCalls += 1;
        },
      },
    };

    controller.mountFooterIfEnabled(ctx);
    controller.updateTaskWidget(ctx, sampleTask());
    assert.equal(footerCalls, 0);
    assert.equal(widgetCalls, 0);
    controller.dispose();
  });

  it('mounts footer and toggles active task widget via ObservabilityUiController', () => {
    let mountedFooter: PiComponent | null = null;
    const widgets = new Map<string, PiWidgetFactory | string[] | undefined>();
    const tracker = new LiveTelemetryTracker();
    const controller = new ObservabilityUiController({
      tracker,
      getEnv: () => ({}),
    });

    const ctx: PiExtensionContext = {
      cwd: '/tmp/repo',
      hasUI: true,
      mode: 'tui',
      model: { id: 'gpt-5', contextWindow: 128_000 },
      getContextUsage: () => ({ tokens: 64_000, contextWindow: 128_000, percent: 50 }),
      ui: {
        setFooter(factory: PiFooterFactory | undefined) {
          if (factory) {
            mountedFooter = factory({ requestRender: () => {} }, ANSI_THEME, {
              getGitBranch: () => 'main',
              getExtensionStatuses: () => new Map([['farmslot', 'farmslot 3/7']]),
            });
          } else {
            mountedFooter = null;
          }
        },
        setWidget(key, content) {
          widgets.set(key, content);
        },
      },
    };

    controller.mountFooterIfEnabled(ctx);
    assert.ok(mountedFooter);
    const renderedFooter = (mountedFooter as PiComponent).render(100).map(stripAnsi);
    assert.match(renderedFooter[0], /gpt-5 \(main\)/);
    assert.match(renderedFooter[1], /ctx 50% \(64k\/128k\)/);

    const task = sampleTask();
    controller.updateTaskWidget(ctx, task);
    const factory = widgets.get(TASK_WIDGET_KEY);
    assert.equal(typeof factory, 'function');
    const widgetLines = (factory as PiWidgetFactory)({}, ANSI_THEME).render(80).map(stripAnsi);
    assert.match(widgetLines[0], /Implement Pi Live Observability/);

    // Toggle off clears the widget.
    controller.setTaskWidgetEnabled(false, ctx, task);
    assert.equal(widgets.get(TASK_WIDGET_KEY), undefined);

    // Toggle back on restores the widget.
    controller.setTaskWidgetEnabled(true, ctx, task);
    assert.equal(typeof widgets.get(TASK_WIDGET_KEY), 'function');

    (mountedFooter as PiComponent).dispose?.();
    controller.dispose();
  });

  it('does not remount footer on repeated ctx wrappers, resists out-of-order old dispose clobber, and ignores stale ctx after shutdown', () => {
    let setFooterCalls = 0;
    const mounted: PiComponent[] = [];
    let rendersTui1 = 0;
    let rendersTui2 = 0;
    let contextUsageCalls = 0;

    const tracker = new LiveTelemetryTracker();
    const controller = new ObservabilityUiController({
      tracker,
      getEnv: () => ({}),
      refreshIntervalMs: 60_000,
    });

    const sharedUi1: PiExtensionUIContext = {
      setFooter(factory: PiFooterFactory | undefined) {
        setFooterCalls += 1;
        if (factory) {
          mounted.push(
            factory(
              {
                requestRender: () => {
                  rendersTui1 += 1;
                },
              },
              ANSI_THEME,
              {
                getGitBranch: () => 'main',
                getExtensionStatuses: () => new Map(),
              },
            ),
          );
        }
      },
    };

    const makeCtx = (ui: PiExtensionUIContext): PiExtensionContext => ({
      cwd: '/tmp/repo',
      hasUI: true,
      mode: 'tui',
      getContextUsage: () => {
        contextUsageCalls += 1;
        return { tokens: 10_000, contextWindow: 100_000, percent: 10 };
      },
      ui,
    });

    // Repeated lifecycle events with fresh ctx wrappers around the same ui must NOT call setFooter again.
    controller.mountFooterIfEnabled(makeCtx(sharedUi1));
    controller.mountFooterIfEnabled(makeCtx(sharedUi1));
    controller.mountFooterIfEnabled(makeCtx(sharedUi1));
    assert.equal(setFooterCalls, 1);
    assert.equal(mounted.length, 1);

    // Simulate remount on a new UI host where new factory runs BEFORE old component is disposed.
    const sharedUi2: PiExtensionUIContext = {
      setFooter(factory: PiFooterFactory | undefined) {
        setFooterCalls += 1;
        if (factory) {
          mounted.push(
            factory(
              {
                requestRender: () => {
                  rendersTui2 += 1;
                },
              },
              ANSI_THEME,
              {
                getGitBranch: () => 'main',
                getExtensionStatuses: () => new Map(),
              },
            ),
          );
        }
      },
    };

    const ctx2 = makeCtx(sharedUi2);
    controller.mountFooterIfEnabled(ctx2);
    assert.equal(setFooterCalls, 2);
    assert.equal(mounted.length, 2);

    // Disposing the stale component MUST NOT clobber activeTui or stop renders on the new component.
    mounted[0].dispose?.();
    const beforeRenderCount = rendersTui2;
    tracker.onTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: Date.now() }, ctx2);
    controller.syncActivityTimer(ctx2);
    assert.ok(rendersTui2 > beforeRenderCount, 'Expected new TUI to still receive requestRender');
    assert.ok(rendersTui1 >= 0);

    // Rendering the superseded component returns [] and does not read context usage.
    const callsBeforeStaleRender = contextUsageCalls;
    assert.deepEqual(mounted[0].render(80), []);
    assert.equal(contextUsageCalls, callsBeforeStaleRender);

    // On controller.dispose() (session_shutdown), even the latest component must not touch stale ctx.
    controller.dispose();
    const callsAfterDispose = contextUsageCalls;
    assert.deepEqual(mounted[1].render(80), []);
    assert.equal(contextUsageCalls, callsAfterDispose);
  });

  it('formats /farmslot-stats output concisely', () => {
    const statsText = formatStatsSnapshot(sampleTelemetry(), sampleTask());
    assert.match(statsText, /Farmslot Pi Live Stats:/);
    assert.match(statsText, /84\.2 tok\/s \(est\)/);
    assert.match(statsText, /TTFT=0\.6s/);
    assert.match(statsText, /42% \(84k\/200k\) \[normal\]/);
    assert.match(statsText, /cache=88%/);
    assert.match(statsText, /cost=\$0\.14/);
    const quoted = sampleTelemetry();
    quoted.sessionUsage.quotedCostUsd = 0.04;
    assert.match(formatStatsSnapshot(quoted, sampleTask()), /cost=~\$0\.14/);
    assert.match(statsText, /touched=2 files/);
    assert.match(statsText, /Implement Pi Live Observability \(3\/7\)/);
  });
});
