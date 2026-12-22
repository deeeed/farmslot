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

test('ended sessions list for less, and nothing is hidden or cut from the others', () => {
  const rows = Array.from({ length: 120 }, (_, index) =>
    row(index, index < 4 ? 'idle' : 'closed', 0),
  );
  const listed = boundListedSessions(rows);
  const ended = bytes(listed.slice(4));
  assert.ok(ended < bytes(rows.slice(4)) * 0.8, `116 ended rows are ${ended} bytes`);
  assert.deepEqual(
    listed.map(({ id }) => id),
    rows.map(({ id }) => id),
  );
  // A session that has not ended keeps its whole row.
  for (let index = 0; index < 4; index++) assert.equal(listed[index], rows[index]);
});

test('an ended session whose process may still run does not list as resumable', () => {
  const running = { ...row(1, 'closed'), processStopped: false };
  const [listed] = boundListedSessions<NativeSessionSummary>([running]);
  assert.equal(listed?.processPid, running.processPid);
  const [stopped] = boundListedSessions<NativeSessionSummary>([row(1, 'closed')]);
  assert.equal(stopped?.processPid, undefined);
});

test('an ended row keeps what lists show: state, name, capabilities, cost, prompt and links', () => {
  const source = row(1, 'closed');
  const [listed] = boundListedSessions<NativeSessionSummary>([source]);
  assert.ok(listed);
  assert.equal(listed.processIdentity, undefined);
  assert.equal(listed.nativeSessionPath, undefined);
  const { attachments: _live, steer: _steer, ...ended } = source.capabilities;
  assert.deepEqual(listed.capabilities, ended);
  assert.equal(listed.liveUsage?.costUsd, 12.5);
  assert.equal(listed.liveUsage?.inputTokens, undefined);
  assert.equal(listed.openingPromptSnippet, source.openingPromptSnippet);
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
