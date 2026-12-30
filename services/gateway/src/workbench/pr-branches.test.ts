import assert from 'node:assert/strict';
import { test } from 'node:test';

import { prBranchIndex, withPrBranches } from './pr-branches.js';

test('a watched PR gives its link the head branch, unless it is finished or from a fork', () => {
  const watched = (number: number, headRepository: string, state: 'open' | 'merged' = 'open') => ({
    config: { pr: { host: 'github.com', repo: 'acme/app', number } },
    observation: { state, repairAccess: { allowed: true, headRepository, headBranch: 'feat/x' } },
  });
  const link = (number: number, branch?: string) => ({
    host: 'github.com',
    repo: 'Acme/App',
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    ...(branch ? { branch } : {}),
    source: 'auto' as const,
    attachedAt: '2026-01-01T00:00:00.000Z',
  });
  const index = prBranchIndex([
    watched(7, 'acme/APP'),
    watched(8, 'someone/app'),
    watched(9, 'acme/app'),
    watched(10, 'acme/app', 'merged'),
  ]);
  const links = {
    prs: [link(7), link(8), link(9, 'own'), link(10)],
    tickets: [],
    runIds: [],
    dropIds: [],
  };
  // Newest first, with the finished one last.
  assert.deepEqual(
    withPrBranches(links, index)?.prs.map(({ number, branch, finished }) => [
      number,
      branch,
      finished,
    ]),
    [
      [9, 'own', undefined],
      [8, undefined, undefined],
      [7, 'feat/x', undefined],
      [10, undefined, true],
    ],
  );
});
