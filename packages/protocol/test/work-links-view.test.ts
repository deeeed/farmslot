import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type DropItem,
  emptyNativeSessionWorkLinks,
  type NativeSessionObservableWork,
  type NativeSessionPrLink,
  sessionWorkLinkItems,
} from '../src/index.js';
import {
  workBranch,
  workDirtyWord,
  workPrEvidence,
  workSlotTarget,
} from '../src/native-session-models/index.js';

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
  assert.deepEqual(evidence([pr(7)], drops), [['acme/app#7', '', 'one,three,four']]);
  assert.deepEqual(evidence([pr(7), pr(70)], drops), [
    ['acme/app#7', '', 'one,three'],
    ['acme/app#70', '', 'two'],
  ]);
  assert.deepEqual(
    evidence([pr(7), pr(7, 'acme/site')], [...drops, drop('five', 'acme/site#7')]),
    [
      ['acme/app#7', '', ''],
      ['acme/site#7', '', 'five'],
    ],
    'a bare number names neither of two repositories',
  );
});

test('a drop of another repository, host or an unread one belongs to no linked PR', () => {
  const foreign = [
    drop('fork', 'https://github.com/notacme/app/pull/7'),
    drop('host', 'https://git.example.org/acme/app/pull/7'),
    drop('hyphen', 'other/widget-pr#7'),
  ];
  assert.deepEqual(evidence([pr(7)], foreign), [['acme/app#7', '', '']]);
  const own = [drop('own', 'See github.com/acme/app/pull/7')];
  assert.deepEqual(evidence([pr(7)], own), [['acme/app#7', '', 'own']]);
  const links = { ...emptyNativeSessionWorkLinks(), prs: [pr(7)], dropIds: ['gone'] };
  const unread = workPrEvidence(links, sessionWorkLinkItems(links), [], work, 'feat/x');
  assert.deepEqual([...unread.values()], [{ drops: [] }]);
});

test('the verdict stands under the PR of the branch it proves, never under another', () => {
  const both = [pr(7, 'acme/app', 'feat/x'), pr(8, 'acme/app', 'feat/y')];
  assert.deepEqual(
    evidence(both, []).map(([, proof]) => proof),
    ['Verified @ a1b2c3d', ''],
  );
  assert.equal(evidence([pr(8, 'acme/app', 'feat/y')], [])[0]?.[1], '');
  const reopened = [pr(7, 'acme/app', 'feat/x'), pr(8, 'acme/app', 'feat/x')];
  assert.deepEqual(
    evidence(reopened, []).map(([, proof]) => proof),
    ['', ''],
    'two PRs of one branch name neither',
  );
  assert.equal(evidence([pr(9, 'acme/site', 'feat/x')], [])[0]?.[1], '');
  assert.equal(evidence([pr(9)], [])[0]?.[1], '', 'a link without a branch may be a reference');
});

test('the branch of a verdict comes from a current reading alone', () => {
  const git = {
    branch: 'feat/x',
    headSha: 'a1b2c3d4e5',
    dirtyFiles: [],
    dirtyCount: 0,
    signature: { kind: 'none' as const, status: 'none' as const },
  };
  const detail = { summary: work, steps: [], asks: [], git };
  assert.equal(workBranch({}, work, detail), 'feat/x');
  assert.equal(workBranch({ cwdGit: { branch: 'feat/x' } }, work, detail), 'feat/x');
  assert.equal(workBranch({ cwdGit: { branch: 'feat/y' } }, work, detail), undefined);
  assert.equal(workBranch({}, { ...work, updatedAt: 2 }, detail), undefined, 'an older reading');
  assert.equal(workBranch({}, work, undefined), undefined);
});

test('a slot opens itself, and a project takes the PR of the branch, else the branch', () => {
  type Pr = NativeSessionPrLink;
  const target = (branch: string, ...prs: Pr[]) => {
    const workLinks = { ...emptyNativeSessionWorkLinks(), branch, prs };
    const found = workSlotTarget({ project, workLinks });
    if (found?.kind !== 'project') return found;
    return found.pr ? `${found.pr.repo}#${found.pr.number}` : (found.branch ?? 'none');
  };
  assert.deepEqual(workSlotTarget({ project: { ...project, slotId: 'app-1' } }), {
    kind: 'slot',
    slotId: 'app-1',
  });
  assert.equal(workSlotTarget({ workLinks: emptyNativeSessionWorkLinks() }), undefined);
  assert.equal(target('feat/x', pr(7, 'acme/app', 'feat/x'), pr(8)), 'acme/app#7');
  assert.equal(target('feat/x', pr(8), pr(9, 'acme/site')), 'acme/app#8');
  assert.equal(target('feat/x', pr(7), pr(8)), 'feat/x', 'none of two unnamed PRs is guessed');
  assert.equal(target('feat/x', pr(7, 'acme/app', 'feat/old')), 'feat/x', 'other work');
  const pinned = { ...emptyNativeSessionWorkLinks(), branch: 'feat/old' };
  const workLinks = { ...pinned, prs: [pr(7, 'acme/app', 'feat/old')] };
  assert.deepEqual(
    workSlotTarget({ project, cwdGit: { branch: 'feat/new' }, workLinks }),
    { kind: 'project', project: 'app-farm', branch: 'feat/new' },
    'the checkout wins over a branch pinned to the links',
  );
  assert.equal(target('feat/x', { ...pr(7), finished: true }), 'feat/x', 'merged work');
  assert.equal(target('feat/x'), 'feat/x');
  assert.equal(target('main'), 'none');
  assert.equal(target('a1b2c3d'), 'none', 'a detached checkout has no branch to check out');
});

test('a changed file is named from either form of its status', () => {
  const words = [' D', 'AD', 'D ', 'M', ' M', '??', 'UD', 'R '].map(workDirtyWord);
  assert.deepEqual(words, [
    ...['deleted', 'deleted', 'deleted', 'modified', 'modified'],
    ...['untracked', 'conflict', 'renamed'],
  ]);
});
