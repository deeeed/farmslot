import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type DropItem,
  emptyNativeSessionWorkLinks,
  type NativeSessionObservableWork,
  sessionWorkLinkItems,
} from '../src/index.js';
import { workPrEvidence, workSlotTarget } from '../src/native-session-models/index.js';

const work: NativeSessionObservableWork = {
  id: 'a'.repeat(32),
  title: 'Ship',
  state: 'running',
  done: 0,
  total: 0,
  verifiedPass: true,
  freshness: 'verified',
  headSha: 'a1b2c3d4e5',
  updatedAt: 1,
};
const pr = (number: number, repo = 'acme/app', branch?: string) => ({
  host: 'github.com',
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  ...(branch ? { branch } : {}),
  source: 'auto' as const,
  attachedAt: '2026-01-01T00:00:00.000Z',
});
const drop = (id: string, label: string, more: Partial<DropItem> = {}): DropItem => ({
  id,
  kind: 'text',
  text: '',
  label,
  principalId: 'p',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...more,
});
const project = { id: 'app-farm', label: 'app', repo: 'acme/app' };

function evidence(prs: ReturnType<typeof pr>[], drops: DropItem[], branch = 'feat/x') {
  const links = {
    ...emptyNativeSessionWorkLinks(),
    repo: 'acme/app',
    branch,
    prs,
    dropIds: drops.map(({ id }) => id),
  };
  const found = workPrEvidence(links, sessionWorkLinkItems(links), drops, work, branch);
  return [...found].map(([key, { proof, drops: own }]) => [
    key.replace('github.com/', ''),
    proof?.label ?? '',
    own.map(({ id }) => id).join(),
  ]);
}

test('drops go to the PRs they name, and unnamed ones to the only PR', () => {
  const drops = [
    drop('one', 'Proof for PR #7'),
    drop('two', 'Shots', { text: 'https://github.com/acme/app/pull/70' }),
    drop('three', 'Dark mode', { slug: 'pr-7-dark' }),
    drop('four', 'Notes'),
  ];
  assert.deepEqual(evidence([pr(7)], drops), [
    ['acme/app#7', 'Verified @ a1b2c3d', 'one,three,four'],
  ]);
  assert.deepEqual(evidence([pr(7), pr(70)], drops), [
    ['acme/app#7', '', 'one,three'],
    ['acme/app#70', '', 'two'],
  ]);
  assert.deepEqual(
    evidence([pr(7), pr(7, 'acme/site')], [...drops, drop('five', 'acme/site#7')]),
    [
      ['acme/app#7', 'Verified @ a1b2c3d', ''],
      ['acme/site#7', '', 'five'],
    ],
    'a bare number names neither of two repositories',
  );
});

test('the verdict stands under the PR of the branch it proves, never under another', () => {
  const both = [pr(7, 'acme/app', 'feat/x'), pr(8, 'acme/app', 'feat/y')];
  assert.deepEqual(
    evidence(both, []).map(([, proof]) => proof),
    ['Verified @ a1b2c3d', ''],
  );
  assert.equal(evidence([pr(8, 'acme/app', 'feat/y')], [])[0]?.[1], '');
  assert.equal(evidence([pr(9, 'acme/site')], [])[0]?.[1], '');
});

test('a slot opens itself, and a project takes the PR of the branch, else the branch', () => {
  const links = (branch: string, ...prs: ReturnType<typeof pr>[]) => ({
    ...emptyNativeSessionWorkLinks(),
    branch,
    prs,
  });
  const target = (branch: string, ...prs: ReturnType<typeof pr>[]) => {
    const found = workSlotTarget({ project, workLinks: links(branch, ...prs) });
    return found?.kind === 'project' ? (found.target ?? 'none') : found;
  };
  assert.deepEqual(workSlotTarget({ project: { ...project, slotId: 'app-1' } }), {
    kind: 'slot',
    slotId: 'app-1',
  });
  assert.equal(workSlotTarget({ workLinks: links('feat/x') }), undefined);
  assert.equal(target('feat/x', pr(7, 'acme/app', 'feat/x'), pr(8)), 'acme/app#7');
  assert.equal(target('feat/x', pr(7), pr(8), pr(9, 'acme/site')), 'acme/app#8');
  assert.equal(target('feat/x'), 'feat/x');
  assert.equal(target('main'), 'none');
  assert.equal(target('a1b2c3d'), 'none', 'a detached checkout has no branch to complete');
});
