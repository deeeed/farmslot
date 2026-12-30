import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionPrLink, PRStatus } from '@farmslot/protocol';

import {
  cachedPrFacts,
  createdSessionPrs,
  hiddenSessionPrs,
  prFactsOf,
  setPrListReaders,
  unlinkedPrs,
  visibleSessionPrs,
} from './session-prs.js';

const STARTED = '2026-12-30T10:00:00.000Z';
const status = (pr: number, extra: Partial<PRStatus> = {}): PRStatus => ({
  pr,
  title: `PR ${pr}`,
  summary: null,
  repo: 'Acme/App',
  headRef: 'feat/x',
  project: 'app',
  slot: null,
  session: null,
  checks: [],
  checkSummary: { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0 },
  allPassed: true,
  anyFailed: false,
  failedNames: [],
  botComments: [],
  actionableBotComments: [],
  prState: 'OPEN',
  createdAt: '2026-12-30T11:00:00.000Z',
  merged: false,
  mergeable: 'MERGEABLE',
  mergeConflict: false,
  reviewDecision: '',
  recommendation: 'IN_REVIEW',
  ...extra,
});
const link = (number: number, extra: Partial<NativeSessionPrLink> = {}): NativeSessionPrLink => ({
  host: 'github.com',
  repo: 'acme/app',
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  source: 'auto',
  attachedAt: STARTED,
  ...extra,
});
const session = {
  cwdGit: { repo: 'acme/app', branch: 'feat/x' },
  startedAt: STARTED,
  lastTurnEndedAt: '2026-12-30T12:00:00.000Z',
};
const numbers = (prs: readonly { number: number }[]) => prs.map(({ number }) => number);

test('a session opened the open PRs of its branch that are younger than it, and those its host saw', () => {
  const facts = prFactsOf([
    status(1),
    status(2, { createdAt: '2026-12-30T09:00:00.000Z' }), // sent to review it
    status(3, { prState: 'MERGED', merged: true }),
    status(4, { headRef: 'feat/y' }),
    status(5, { repo: 'other/app' }),
    status(6, { createdAt: null }),
  ]);
  const found = createdSessionPrs(session, facts);
  assert.deepEqual(numbers(found), [1]);
  assert.deepEqual([found[0]?.role, found[0]?.branch], ['created', 'feat/x']);
  assert.deepEqual(numbers(createdSessionPrs({ cwdGit: session.cwdGit }, facts)), []);
  // Another chat opened it in the same checkout after this one's last turn.
  const over = { ...session, lastTurnEndedAt: '2026-12-30T10:30:00.000Z' };
  assert.deepEqual(numbers(createdSessionPrs(over, facts)), []);
  const oldHost = { ...session, lastTurnEndedAt: undefined };
  assert.deepEqual(numbers(createdSessionPrs(oldHost, facts)), []);
  const running = { ...over, turnStartedAt: '2026-12-30T10:40:00.000Z' };
  assert.deepEqual(numbers(createdSessionPrs(running, facts)), [1]);
  // A PR from a shared branch is a fork's.
  const main = { ...session, cwdGit: { repo: 'acme/app', branch: 'main' } };
  assert.deepEqual(
    numbers(createdSessionPrs(main, prFactsOf([status(7, { headRef: 'main' })]))),
    [],
  );
  const seen = createdSessionPrs(
    {
      ...session,
      createdPrs: [
        { repo: 'x/y', number: 9 },
        { repo: '../y', number: 8 },
      ],
    },
    facts,
  );
  assert.deepEqual(numbers(seen), [9, 1]);
});

test('an automatic link never returns once dismissed, and only upgrades an automatic one', () => {
  const record = {
    workLinks: {
      prs: [
        link(1, { role: 'created' }),
        link(2, { role: 'linked' }),
        link(3, { source: 'manual' }),
      ],
    },
    autoOverflow: { prs: [link(4), link(7, { role: 'created' })] },
    dismissedAutoLinks: ['prs:github.com/acme/app#5'],
  };
  const wanted = [1, 2, 3, 4, 5, 6, 7].map((number) => link(number, { role: 'created' }));
  assert.deepEqual(numbers(unlinkedPrs(record, wanted)), [2, 4, 6]);
});

test('pills pick the newest PRs from the listed and the parked ones', () => {
  const at = (number: number) => `2026-12-30T10:00:${String(number).padStart(2, '0')}.000Z`;
  const all = Array.from({ length: 23 }, (_, i) => link(i + 1, { attachedAt: at(i + 1) }));
  const record = { workLinks: { prs: all.slice(0, 20) }, autoOverflow: { prs: all.slice(20) } };
  const facts = prFactsOf([status(23, { prState: 'MERGED', merged: true })]);
  const shown = visibleSessionPrs(record, facts);
  assert.deepEqual(
    numbers(shown),
    [22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  );
  assert.deepEqual(numbers(hiddenSessionPrs(record)), [3, 2, 1]);
  visibleSessionPrs(record, facts);
  assert.equal(
    visibleSessionPrs(record, facts),
    visibleSessionPrs(record, facts),
    'computed once per record and PR list',
  );
});

test('only an owner who may read every repository gets facts from the farm PR list', () => {
  const asked: string[] = [];
  setPrListReaders((owner) => {
    asked.push(owner);
    return false;
  });
  const none = cachedPrFacts(undefined);
  assert.equal(cachedPrFacts('member'), none);
  assert.equal(cachedPrFacts('member'), none);
  assert.deepEqual(asked, ['member'], 'asked once for all rows of one answer');
  setPrListReaders(() => false);
});
