import assert from 'node:assert/strict';
import test from 'node:test';

import { decideLeadClose } from './lead-close-decision.js';

const clean = { files: [], commits: [] };
const unpushed = { files: [], commits: [{ sha: 'a'.repeat(40), subject: 'work' }] };
const dirty = { files: ['src/a.ts', 'b.md'], commits: [] };

test('clean and published work closes and drops the local branch unless it is kept', () => {
  const closed = { close: true, savePatch: false, discardsCommits: false };
  assert.deepEqual(decideLeadClose(clean, undefined, false), { ...closed, keepBranch: false });
  assert.deepEqual(decideLeadClose(clean, 'discard', false), { ...closed, keepBranch: false });
  assert.deepEqual(decideLeadClose(clean, 'keep', false), { ...closed, keepBranch: true });
});

test('unsaved work refuses by default and names what would be lost', () => {
  const commits = decideLeadClose(unpushed, undefined, false);
  assert.ok(!commits.close);
  assert.match(commits.reason, /1 unpushed commit\./);
  const files = decideLeadClose({ ...unpushed, files: dirty.files }, undefined, false);
  assert.ok(!files.close);
  assert.match(files.reason, /2 uncommitted files and 1 unpushed commit/);
});

test('unknown publication is not proof that commits are safe', () => {
  const state = { ...clean, unverified: 'fetch failed' };
  const refused = decideLeadClose(state, undefined, false);
  assert.ok(!refused.close);
  assert.match(refused.reason, /fetch failed/);
  assert.deepEqual(decideLeadClose(state, 'discard', false), {
    close: true,
    savePatch: false,
    keepBranch: false,
    discardsCommits: true,
  });
});

test('keep saves a patch and the branch; discard drops both', () => {
  assert.deepEqual(decideLeadClose(dirty, 'keep', false), {
    close: true,
    savePatch: true,
    keepBranch: true,
    discardsCommits: false,
  });
  assert.deepEqual(decideLeadClose({ ...unpushed, files: dirty.files }, 'discard', false), {
    close: true,
    savePatch: false,
    keepBranch: false,
    discardsCommits: true,
  });
});

test('a linked PR keeps the branch and refuses to discard its commits', () => {
  const linked = decideLeadClose(clean, undefined, true);
  assert.ok(linked.close && linked.keepBranch);
  assert.ok(!decideLeadClose(unpushed, 'discard', true).close);
  assert.ok(!decideLeadClose(unpushed, undefined, true).close);
  const dropsFiles = decideLeadClose(dirty, 'discard', true);
  assert.ok(dropsFiles.close && dropsFiles.keepBranch && !dropsFiles.savePatch);
});
