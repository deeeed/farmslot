import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  LiveTelemetryTracker,
  type PiExtensionContext,
  resolveRolloverTone,
} from '../src/index.js';

function createClock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('LiveTelemetryTracker', () => {
  it('computes TTFT, live streaming tok/s from char/4 estimate, and reconciles to exact tokens on turn_end', () => {
    const clock = createClock(10_000);
    const tracker = new LiveTelemetryTracker({ now: clock.now, rollingWindowMs: 3_000 });
    const ctx: PiExtensionContext = {
      cwd: '/tmp/repo',
      model: { provider: 'anthropic', id: 'claude-sonnet-4', contextWindow: 200_000 },
      thinkingLevel: 'medium',
      getContextUsage: () => ({ tokens: 84_000, contextWindow: 200_000, percent: 42 }),
    };

    tracker.onTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: clock.now() }, ctx);

    // 600ms until first assistant delta -> TTFT = 600ms.
    clock.advance(600);
    tracker.onMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: 'a'.repeat(40), // 10 estimated tokens
        },
      },
      ctx,
    );

    let snap = tracker.getSnapshot(ctx);
    assert.equal(snap.isStreaming, true);
    assert.equal(snap.ttftMs, 600);
    assert.equal(snap.rateIsExact, false);
    assert.equal(snap.turnOutputTokens, 10);
    assert.ok(snap.liveTokensPerSec !== null && snap.liveTokensPerSec > 0);

    // 500ms later: 80 chars (20 estimated tokens); 500ms later: 120 chars (30 estimated tokens).
    clock.advance(500);
    tracker.onMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'b'.repeat(80),
        },
      },
      ctx,
    );
    clock.advance(500);
    tracker.onMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 1,
          delta: 'c'.repeat(120),
        },
      },
      ctx,
    );

    snap = tracker.getSnapshot(ctx);
    // Total 60 est tokens over 1.0s since firstTokenAt -> 60 tok/s rolling & turn average.
    assert.ok(snap.liveTokensPerSec !== null);
    assert.ok(
      Math.abs(snap.liveTokensPerSec - 60) < 0.1,
      `Expected ~60, got ${snap.liveTokensPerSec}`,
    );
    assert.equal(snap.turnOutputTokens, 60);
    assert.equal(snap.rateIsExact, false);

    // Stream ends before tool execution so tool time does not distort tok/s.
    tracker.onMessageUpdate(
      {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'done',
          reason: 'toolUse',
          message: { role: 'assistant' },
        },
      },
      ctx,
    );

    // Simulate a 4s tool run between stream completion and turn_end.
    clock.advance(4_000);
    tracker.onTurnEnd(
      {
        type: 'turn_end',
        turnIndex: 0,
        message: {
          role: 'assistant',
          usage: {
            input: 10_000,
            output: 90, // exact provider tokens override char/4 estimate (60)
            cacheRead: 88_000,
            cacheWrite: 2_000,
            cost: { total: 0.14 },
          },
        },
      },
      ctx,
    );

    snap = tracker.getSnapshot(ctx);
    assert.equal(snap.isStreaming, false);
    assert.equal(snap.turnCount, 1);
    assert.equal(snap.rateIsExact, true);
    assert.equal(snap.turnOutputTokens, 90);
    // 90 exact tokens over 1.0s generation window (excluding 4s tool wait) -> 90 tok/s.
    assert.ok(
      snap.lastTurnTokensPerSec !== null && Math.abs(snap.lastTurnTokensPerSec - 90) < 0.1,
      `Expected ~90 tok/s, got ${snap.lastTurnTokensPerSec}`,
    );
    assert.equal(snap.ttftMs, 600);
    assert.equal(snap.cacheHitPercent, 88);
    assert.equal(snap.sessionUsage.costUsd, 0.14);
    assert.equal(snap.context.percent, 42);
    assert.equal(snap.context.tone, 'normal');
  });

  it('uses streamed exact output usage when provider reports incremental output tokens', () => {
    const clock = createClock(5_000);
    const tracker = new LiveTelemetryTracker({ now: clock.now });

    tracker.onTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: clock.now() });
    clock.advance(200);
    tracker.onMessageUpdate({
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: {
        type: 'text_delta',
        delta: 'hello',
        partial: {
          role: 'assistant',
          usage: { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0 },
        },
      },
    });
    clock.advance(500);
    tracker.onMessageUpdate({
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: {
        type: 'text_delta',
        delta: ' world',
        partial: {
          role: 'assistant',
          usage: { input: 1000, output: 70, cacheRead: 0, cacheWrite: 0 },
        },
      },
    });

    const snap = tracker.getSnapshot();
    assert.equal(snap.rateIsExact, true);
    assert.equal(snap.turnOutputTokens, 70);
    // 70 tokens over 0.5s -> 140 tok/s
    assert.ok(
      snap.liveTokensPerSec !== null && Math.abs(snap.liveTokensPerSec - 140) < 0.1,
      `Expected ~140 tok/s, got ${snap.liveTokensPerSec}`,
    );
    assert.equal(snap.cacheHitPercent, null);
  });

  it('keeps realistic estimated live tok/s when Anthropic reports placeholder usage.output=1 during streaming and reconciles on done/turn_end', () => {
    const clock = createClock(15_000);
    const tracker = new LiveTelemetryTracker({ now: clock.now, rollingWindowMs: 3_000 });

    tracker.onTurnStart({ type: 'turn_start', turnIndex: 0, timestamp: clock.now() });
    clock.advance(400);

    // Emit 5 deltas (each 80 chars = 20 estimated tokens) spaced 250ms apart,
    // while Anthropic keeps reporting placeholder usage.output = 1 on every partial.
    for (let i = 0; i < 5; i += 1) {
      if (i > 0) clock.advance(250);
      tracker.onMessageUpdate({
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: {
          type: 'text_delta',
          delta: 'w'.repeat(80),
          partial: {
            role: 'assistant',
            usage: { input: 5_000, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        },
      });
    }

    // 100 estimated tokens over 1.0s since firstTokenAt -> ~100 tok/s (never ~1 tok/s!).
    const liveSnap = tracker.getSnapshot();
    assert.equal(liveSnap.isStreaming, true);
    assert.equal(liveSnap.rateIsExact, false);
    assert.equal(liveSnap.turnOutputTokens, 100);
    assert.ok(
      liveSnap.liveTokensPerSec !== null && Math.abs(liveSnap.liveTokensPerSec - 100) < 0.5,
      `Expected ~100 tok/s while streaming with placeholder output=1, got ${liveSnap.liveTokensPerSec}`,
    );
    assert.equal(liveSnap.ttftMs, 400);

    // Final done + turn_end delivers exact output tokens (125).
    tracker.onMessageUpdate({
      type: 'message_update',
      message: { role: 'assistant' },
      assistantMessageEvent: {
        type: 'done',
        reason: 'stop',
        message: {
          role: 'assistant',
          usage: { input: 5_000, output: 125, cacheRead: 0, cacheWrite: 0 },
        },
      },
    });
    tracker.onTurnEnd({
      type: 'turn_end',
      turnIndex: 0,
      message: {
        role: 'assistant',
        usage: { input: 5_000, output: 125, cacheRead: 0, cacheWrite: 0, cost: { total: 0.04 } },
      },
    });

    const finalSnap = tracker.getSnapshot();
    assert.equal(finalSnap.isStreaming, false);
    assert.equal(finalSnap.rateIsExact, true);
    assert.equal(finalSnap.turnOutputTokens, 125);
    assert.ok(
      finalSnap.lastTurnTokensPerSec !== null &&
        Math.abs(finalSnap.lastTurnTokensPerSec - 125) < 0.5,
      `Expected reconciled ~125 tok/s, got ${finalSnap.lastTurnTokensPerSec}`,
    );
  });

  it('accumulates cost across turns and hydrates resumed session entries without double-counting', () => {
    const clock = createClock(1_000);
    const tracker = new LiveTelemetryTracker({ now: clock.now });

    tracker.reset([
      {
        type: 'message',
        message: {
          role: 'assistant',
          usage: {
            input: 2_000,
            output: 100,
            cacheRead: 8_000,
            cacheWrite: 0,
            cost: { total: 0.05 },
          },
        },
      },
      {
        type: 'compaction',
        usage: {
          input: 1_000,
          output: 200,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.02 },
        },
      },
    ]);

    let snap = tracker.getSnapshot();
    assert.equal(snap.turnCount, 1);
    assert.equal(snap.cacheHitPercent, 80);
    assert.ok(Math.abs(snap.sessionUsage.costUsd - 0.07) < 1e-9);

    tracker.onTurnStart({ type: 'turn_start', turnIndex: 1, timestamp: clock.now() });
    clock.advance(1_000);
    tracker.onTurnEnd({
      type: 'turn_end',
      turnIndex: 1,
      message: {
        role: 'assistant',
        durationMs: 1_000,
        usage: {
          input: 500,
          output: 50,
          cacheRead: 4_500,
          cacheWrite: 0,
          cost: { total: 0.03 },
        },
      },
    });

    snap = tracker.getSnapshot();
    assert.equal(snap.turnCount, 2);
    assert.equal(snap.cacheHitPercent, 90);
    assert.ok(Math.abs(snap.sessionUsage.costUsd - 0.1) < 1e-9);
    assert.equal(snap.sessionUsage.output, 350);
  });

  it('tracks active tool executions, elapsed durations, nested calls, errors, and unique touched files', () => {
    const clock = createClock(20_000);
    const tracker = new LiveTelemetryTracker({ now: clock.now });

    tracker.onToolExecutionStart({
      type: 'tool_execution_start',
      toolCallId: 'tool-1',
      toolName: 'bash',
      args: { command: 'yarn test' },
    });
    clock.advance(1_500);
    tracker.onToolExecutionStart({
      type: 'tool_execution_start',
      toolCallId: 'tool-2',
      toolName: 'edit',
      args: { path: 'src/telemetry.ts' },
    });
    // Nested child tool call should still record touched file but not clutter active top-level tools.
    tracker.onToolExecutionStart({
      type: 'tool_execution_start',
      toolCallId: 'tool-2/1',
      parentToolCallId: 'tool-2',
      toolName: 'write',
      args: { file_path: 'src/observability-ui.ts' },
    });
    // Duplicate edit of same path should not double count touchedFiles.
    tracker.onToolExecutionStart({
      type: 'tool_execution_start',
      toolCallId: 'tool-3',
      toolName: 'edit',
      args: { path: 'src/telemetry.ts' },
    });

    clock.advance(2_700);
    let snap = tracker.getSnapshot();
    assert.equal(snap.activeTools.length, 3);
    assert.equal(snap.activeTools[0].toolName, 'bash');
    assert.equal(snap.activeTools[0].elapsedMs, 4_200);
    assert.deepEqual(snap.touchedFiles, ['src/telemetry.ts', 'src/observability-ui.ts']);
    assert.equal(tracker.hasLiveActivity(), true);

    tracker.onToolExecutionEnd({
      type: 'tool_execution_end',
      toolCallId: 'tool-1',
      toolName: 'bash',
      isError: true,
      durationMs: 4_200,
    });
    tracker.onToolExecutionEnd({
      type: 'tool_execution_end',
      toolCallId: 'tool-2',
      toolName: 'edit',
      isError: false,
    });
    tracker.onToolExecutionEnd({
      type: 'tool_execution_end',
      toolCallId: 'tool-3',
      toolName: 'edit',
      isError: false,
    });

    snap = tracker.getSnapshot();
    assert.equal(snap.activeTools.length, 0);
    assert.equal(snap.completedToolCalls, 3);
    assert.equal(snap.failedToolCalls, 1);
    assert.equal(snap.lastCompletedTool?.toolName, 'edit');
    assert.equal(tracker.hasLiveActivity(), false);
  });

  it('classifies context rollover proximity thresholds cleanly', () => {
    assert.equal(resolveRolloverTone(null), 'normal');
    assert.equal(resolveRolloverTone(0), 'normal');
    assert.equal(resolveRolloverTone(64.9), 'normal');
    assert.equal(resolveRolloverTone(65), 'warn');
    assert.equal(resolveRolloverTone(79.9), 'warn');
    assert.equal(resolveRolloverTone(80), 'critical');
    assert.equal(resolveRolloverTone(99), 'critical');
  });
});
