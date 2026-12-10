import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

const { renderRunCost } = await import('./run-detail-cost.js');

function litText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(litText).join('');
  if (value && typeof value === 'object' && 'strings' in value && 'values' in value) {
    const { strings, values } = value as { strings: readonly string[]; values: readonly unknown[] };
    return strings.map((s, i) => s + (i < values.length ? litText(values[i]) : '')).join('');
  }
  return '';
}

function makeRun(partial: Partial<Run>): Run {
  const now = '2026-12-10T00:00:00.000Z';
  return {
    id: 'run-live-ui',
    familyId: 'fam-1',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'oss-demo',
    ticketOrPr: 'ISSUE-1',
    slotId: 'slot-1',
    branch: 'feat/demo',
    taskFile: 'TASK.md',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'claude-sonnet-5', runner: 'pi' },
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

test('renderRunCost shows clearly marked live provisional cost for active runs identically across runners', () => {
  for (const runner of ['pi', 'claude', 'codex', 'cursor'] as const) {
    const live = createLiveSessionUsage({
      runner,
      runnerSessionId: `${runner}-1`,
      role: 'dev',
      costUsd: 0.42,
      costSource: 'reported',
      totalTokens: 18_000,
      observedAt: '2026-12-10T00:01:00.000Z',
    });
    const html = litText(
      renderRunCost(
        makeRun({
          metrics: { nudgeCount: 0, model: 'test-model', runner },
          sessionUsage: [
            {
              runner,
              runnerSessionId: `${runner}-1`,
              role: 'dev',
              source: 'unavailable',
              error: 'Session usage has not been measured',
              measuredAt: '2026-12-10T00:00:00.000Z',
            },
          ],
          liveSessionUsage: { [live.sessionKey]: live },
        }),
      ),
    );
    assert.match(html, /~\$0\.42 live/);
    assert.match(html, /1 live session/);
    assert.match(html, /Implementation.*~\$0\.42 live/s);
    assert.doesNotMatch(html, /missing usage/);
  }
});

test('renderRunCost sums finalized session receipts with active provisional live cost and removes live once finalized', () => {
  const finalizedWorker: RunnerSessionUsage = {
    runner: 'codex',
    runnerSessionId: 'codex-1',
    role: 'dev',
    source: 'runner-transcript',
    costUsd: 1.5,
    costStatus: 'estimated',
    totalTokens: 400_000,
    measuredAt: '2026-12-10T00:02:00.000Z',
  };
  const liveReview = createLiveSessionUsage({
    runner: 'claude',
    runnerSessionId: 'claude-rev-1',
    role: 'review',
    costUsd: 0.42,
    costSource: 'reported',
    totalTokens: 50_000,
    observedAt: '2026-12-10T00:03:00.000Z',
  });

  const activeHtml = litText(
    renderRunCost(
      makeRun({
        sessionUsage: [finalizedWorker],
        liveSessionUsage: { [liveReview.sessionKey]: liveReview },
      }),
    ),
  );
  assert.match(activeHtml, /Known subtotal ~\$1\.92/);
  assert.match(activeHtml, /incl\. ~\$0\.42 live/);
  assert.match(activeHtml, /Implementation.*\$1\.50/s);
  assert.match(activeHtml, /Review.*~\$0\.42 live/s);

  // Even if a stale live entry were still present alongside its finalized receipt, reconciliation prevents double count.
  const finalizedReview: RunnerSessionUsage = {
    runner: 'claude',
    runnerSessionId: 'claude-rev-1',
    role: 'review',
    source: 'runner-transcript',
    costUsd: 0.5,
    costStatus: 'estimated',
    totalTokens: 60_000,
    measuredAt: '2026-12-10T00:05:00.000Z',
  };
  const settledHtml = litText(
    renderRunCost(
      makeRun({
        status: 'done',
        sessionUsage: [finalizedWorker, finalizedReview],
        liveSessionUsage: { [liveReview.sessionKey]: liveReview },
      }),
    ),
  );
  assert.match(settledHtml, /Known subtotal \$2\.00/);
  assert.doesNotMatch(settledHtml, /live/i);
});

test('renderRunCost renders explicit unavailable state when available:false without ever displaying fake $0', () => {
  const unavailable = createUnavailableLiveSessionUsage({
    runner: 'cursor',
    runnerSessionId: 'cursor-1',
    role: 'dev',
    reason: 'Runner does not report live usage for this session',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  const html = litText(
    renderRunCost(
      makeRun({
        liveSessionUsage: { [unavailable.sessionKey]: unavailable },
      }),
    ),
  );
  assert.match(html, /Live cost unavailable/);
  assert.match(html, /Runner does not report live usage for this session/);
  assert.doesNotMatch(html, /\$0/);
});
