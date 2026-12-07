import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run, SessionToolUsage } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderToolUsagePanel, segmentLabel, toolUsageSessions } from './run-detail-tool-usage.js';

function makeRun(toolUsage: SessionToolUsage, runner = 'antigravity'): Run {
  return {
    id: 'run-tool-usage-test',
    familyId: 'run-tool-usage-test',
    parentRunId: null,
    familyRootTicketOrPr: 'TEST-1',
    flowType: 'fix-bug',
    lane: 'production',
    variant: null,
    mode: 'interactive',
    status: 'done',
    project: 'fixture',
    ticketOrPr: 'TEST-1',
    slotId: 'slot-1',
    branch: 'fix/test',
    taskFile: null,
    createdAt: '2026-12-07T00:00:00Z',
    updatedAt: '2026-12-07T00:05:00Z',
    decisions: [],
    steps: [],
    metrics: { nudgeCount: 0, runner, model: null },
    sessionUsage: [
      {
        runner,
        runnerSessionId: 'session-1',
        role: 'dev',
        measuredAt: '2026-12-07T00:05:00Z',
        source: 'runner-transcript',
        scope: 'session-total',
        toolUsage,
      },
    ],
  };
}

test('compact run renders exact inline tool summary and step table without expandable clutter', () => {
  const run = makeRun(
    {
      attribution: 'issuedAt',
      toolCalls: 258,
      toolCallsByName: { bash: 222, read: 8, write: 14, edit: 14 },
      toolCallsBeforeFirstMark: 50,
      untimedToolCalls: 0,
      compactions: 0,
      steps: [
        {
          segment: 'before-first-mark',
          stepNumber: 1,
          title: '1. Inspect repository',
          startedAt: '2026-12-07T00:00:00Z',
          endedAt: '2026-12-07T00:01:00Z',
          wallMs: 60_000,
          toolCalls: 50,
          toolCallsByName: { bash: 47, read: 3 },
          totalTokens: 120_000,
          compactions: 0,
        },
        {
          segment: 'after-last-mark',
          startedAt: '2026-12-07T00:01:00Z',
          endedAt: '2026-12-07T00:02:00Z',
          wallMs: 60_000,
          toolCalls: 208,
          toolCallsByName: { bash: 175, edit: 14, write: 14, read: 5 },
          totalTokens: 200_000,
          compactions: 0,
        },
      ],
    },
    'pi',
  );

  const [session] = toolUsageSessions(run);
  assert.ok(session);
  assert.equal(session.byName, 'bash 222 · edit 14 · write 14 · read 8');
  assert.equal(session.byNameHasMore, false);
  assert.equal(segmentLabel(session.steps[1]!), 'After last mark');

  const html = litText(
    renderToolUsagePanel(run, {
      panelOpen: () => true,
      togglePanel: () => {},
    }),
  );
  assert.match(html, /bash 222 · edit 14 · write 14 · read 8/);
  assert.doesNotMatch(html, /tool-usage-all-names/);
  assert.match(html, /1\. Inspect repository/);
  assert.match(html, /After last mark/);
});

test('legacy 275-key ACP run bounds inline summary, exposes full breakdown in details, and highlights stepsUnavailable', () => {
  const toolCallsByName: Record<string, number> = {};
  for (let i = 0; i < 275; i++) {
    const key =
      i % 2 === 0
        ? `cd "/Users/dev/worktree/project" && yarn test --filter=case-${i} && echo "${'a'.repeat(160)}"`
        : `File temp/tasks/run-34fb6b7f/step-${i}/nested/directory/recipe-${i}.json\nextra line`;
    toolCallsByName[key] = i < 3 ? 5 - i : 1;
  }

  const run = makeRun({
    attribution: 'issuedAt',
    toolCalls: 281,
    toolCallsByName,
    toolCallsBeforeFirstMark: null,
    untimedToolCalls: 0,
    steps: [],
    stepsUnavailable: 'Checklist breakdown exceeds the remote receipt limit',
    compactions: null,
    compactionsUnavailable: 'The native journal records no compaction events',
  });

  const [session] = toolUsageSessions(run);
  assert.ok(session);
  assert.equal(session.byNameHasMore, true);
  assert.equal(session.byNameEntries.length, 275);
  assert.match(session.byName, /\+267 more$/);
  assert.equal(session.byName.includes('\n'), false, 'inline summary strips newlines');
  assert.ok(
    session.byName.length < 420,
    `inline summary must stay compact, got ${session.byName.length} chars`,
  );
  assert.match(session.byNameTitle, /\+251 more$/);
  assert.ok(
    session.byNameTitle.length < 2400,
    `tooltip title must stay bounded, got ${session.byNameTitle.length} chars`,
  );

  const html = litText(
    renderToolUsagePanel(run, {
      panelOpen: () => true,
      togglePanel: () => {},
    }),
  );
  assert.match(html, /data-testid="tool-usage-names"/);
  assert.match(html, /\+267 more/);
  assert.match(html, /data-testid="tool-usage-all-names"/);
  assert.match(html, /Show all 275 tool entries/);
  assert.match(html, /data-testid="tool-usage-steps-unavailable"/);
  assert.match(html, /Checklist breakdown exceeds the remote receipt limit/);
});

test('single long legacy tool key truncates inline and offers expandable full-name details', () => {
  const longCommand = `cd "/Users/dev/workspace" && node scripts/verify-step.mjs --verbose --target=${'x'.repeat(80)}`;
  const run = makeRun({
    attribution: 'issuedAt',
    toolCalls: 4,
    toolCallsByName: { [longCommand]: 3, 'file-read': 1 },
    toolCallsBeforeFirstMark: 4,
    untimedToolCalls: 0,
    steps: [
      {
        segment: 'before-first-mark',
        stepNumber: 1,
        title: '1. Verify',
        startedAt: '2026-12-07T00:00:00Z',
        endedAt: '2026-12-07T00:00:30Z',
        wallMs: 30_000,
        toolCalls: 4,
        toolCallsByName: { [longCommand]: 3, 'file-read': 1 },
        totalTokens: 5000,
        compactions: null,
      },
    ],
  });

  const [session] = toolUsageSessions(run);
  assert.ok(session);
  assert.equal(session.byNameHasMore, true);
  assert.match(session.byName, /… 3 · file-read 1$/);
  assert.doesNotMatch(session.byName, /\+\d+ more/);

  const html = litText(
    renderToolUsagePanel(run, {
      panelOpen: () => true,
      togglePanel: () => {},
    }),
  );
  assert.match(html, /Show full tool names/);
  assert.match(html, new RegExp(longCommand.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
