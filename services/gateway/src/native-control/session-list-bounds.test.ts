import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  formatInlineLiveSessionCost,
  type NativeSessionPrLink,
  type NativeSessionSummary,
  type NativeSessionWorkLinks,
} from '@farmslot/protocol';

import { boundListedSessions } from './session-list-bounds.js';

const uuid = (group: number, index: number) =>
  `${String(group).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;

function workLinks(session: number, count: number): NativeSessionWorkLinks {
  const at = '2026-12-20T10:00:00.000Z';
  const list = <T>(item: (index: number) => T) => Array.from({ length: count }, (_, i) => item(i));
  return {
    project: 'farmslot',
    repo: 'deeeed/farmslot',
    branch: `perf/session-${session}`,
    prs: list(
      (index): NativeSessionPrLink => ({
        host: 'github.com',
        repo: 'deeeed/farmslot',
        number: 1_000 + index,
        url: `https://github.com/deeeed/farmslot/pull/${1_000 + index}`,
        branch: `perf/session-${session}-${index}`,
        role: 'created',
        source: 'auto',
        attachedAt: at,
      }),
    ),
    tickets: list((index) => ({
      tracker: 'jira',
      key: `ABC-${index}`,
      url: `https://example.atlassian.net/browse/ABC-${index}`,
      source: 'auto' as const,
      attachedAt: at,
    })),
    runIds: list((index) => uuid(session, index)),
    dropIds: list((index) => uuid(session + 1_000, index)),
  };
}

/** A decorated row as long as those a busy host reports. */
function row(index: number, state: NativeSessionSummary['state'], links = 20) {
  return {
    id: uuid(1, index),
    generation: uuid(2, index),
    hostPid: 4_242,
    processPid: 5_000 + index,
    processIdentity: `farmslot-native-${uuid(3, index)}`,
    runner: 'claude',
    nativeSessionId: uuid(4, index),
    nativeSessionPath: `/Users/dev/.claude/projects/-Users-dev-farmslot-worktrees-perf-${index}/${uuid(4, index)}.jsonl`,
    nativeSessionHasInput: true,
    ownerPrincipalId: uuid(5, 1),
    executionNodeId: 'macwork',
    accountContextId: `native-local:${uuid(5, 1)}`,
    cwd: `/Users/dev/farmslot-worktrees/perf-session-${index}`,
    executable: '/Users/dev/.local/share/claude/versions/2.1.0/claude',
    version: '2.1.0 (Claude Code)',
    model: 'claude-opus-5-6',
    mode: 'default',
    accountMode: 'native',
    approvalMode: 'bypass',
    name: `lane-${index}`,
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
      attachments: ['image'],
    },
    liveUsage: {
      sessionKey: uuid(4, index),
      runner: 'claude',
      runnerSessionId: uuid(4, index),
      nativeSessionId: uuid(1, index),
      model: 'claude-opus-5-6',
      final: false,
      available: true,
      inputTokens: 1_000_000,
      outputTokens: 50_000,
      cacheReadTokens: 9_000_000,
      cacheWriteTokens: 400_000,
      reasoningTokens: 0,
      totalTokens: 10_450_000,
      turns: 90,
      costUsd: 12.5,
      costSource: 'reported',
      observedAt: '2026-12-20T10:00:00.000Z',
    },
    state,
    ...(state === 'closed'
      ? {
          processStopped: true,
          processStopReason: 'process-missing-attested' as const,
          closedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
        }
      : {}),
    workLinks: workLinks(index, links),
    openingPromptSnippet: 'Read and execute the lane brief. '.repeat(16).slice(0, 512),
  } satisfies NativeSessionSummary;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test('120 heavily linked sessions list in a bounded reply that hides none of them', () => {
  const rows = Array.from({ length: 120 }, (_, index) => row(index, index < 4 ? 'idle' : 'closed'));
  const listed = boundListedSessions(rows);
  assert.ok(bytes(rows) > 1_000_000, `fixture is ${bytes(rows)} bytes`);
  const ended = bytes(listed.slice(4));
  assert.ok(ended < 116 * 1_800, `116 ended rows are ${ended} bytes`);
  assert.deepEqual(
    listed.map(({ id }) => id),
    rows.map(({ id }) => id),
  );
  // A session that has not ended keeps its whole row.
  for (let index = 0; index < 4; index++) assert.equal(listed[index], rows[index]);
});

test('the most recently closed sessions keep every link and older ones a counted preview', () => {
  const rows = Array.from({ length: 40 }, (_, index) => row(index, 'closed'));
  const listed: NativeSessionSummary[] = boundListedSessions<NativeSessionSummary>(rows);
  assert.deepEqual(listed[39]!.workLinks, rows[39]!.workLinks);
  assert.equal(listed[39]!.workLinkTotals, undefined);
  const oldest = listed[0]!;
  assert.deepEqual(oldest.workLinks, {
    ...rows[0]!.workLinks,
    prs: rows[0]!.workLinks.prs.slice(-1).map(({ branch: _b, role: _r, ...pr }) => pr),
    tickets: rows[0]!.workLinks.tickets.slice(-1).map(({ url: _url, ...ticket }) => ticket),
    runIds: rows[0]!.workLinks.runIds.slice(-1),
    dropIds: rows[0]!.workLinks.dropIds.slice(-1),
  });
  assert.deepEqual(oldest.workLinkTotals, { prs: 20, tickets: 20, runIds: 20, dropIds: 20 });
  assert.equal(oldest.prCount, 20);
  assert.equal(rows[0]!.workLinks.prs.length, 20, 'the stored row is not changed');
});

test('an ended row keeps what lists show: state, name, capabilities, cost and prompt start', () => {
  const source = row(1, 'closed', 1);
  const [listed] = boundListedSessions<NativeSessionSummary>([source]);
  assert.ok(listed);
  assert.equal(listed.processIdentity, undefined);
  assert.equal(listed.nativeSessionPath, undefined);
  const { attachments: _live, steer: _steer, ...ended } = source.capabilities;
  assert.deepEqual(listed.capabilities, ended);
  assert.equal(listed.liveUsage?.costUsd, 12.5);
  assert.equal(listed.liveUsage?.inputTokens, undefined);
  assert.equal(listed.openingPromptSnippet, source.openingPromptSnippet.slice(0, 80));
  assert.equal(listed.closedAt, source.closedAt);
  assert.deepEqual(listed.workLinks, source.workLinks);
  // A reading without a price of its own keeps the estimate a list would make from its tokens.
  const unpriced = { ...source.liveUsage, costUsd: null, costSource: 'unavailable' as const };
  const [priced] = boundListedSessions<NativeSessionSummary>([{ ...source, liveUsage: unpriced }]);
  assert.deepEqual(
    formatInlineLiveSessionCost({ liveUsage: priced?.liveUsage, model: source.model }),
    formatInlineLiveSessionCost({ liveUsage: unpriced, model: source.model }),
  );
});
