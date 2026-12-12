import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { shellQuote } from '../../core/tmux.js';

import type { resetSlotRepoToIdle } from './slot-tracking.js';
import { git, initPrimaryRepo, reset, slotVars } from './slot-tracking-reset.test-support.js';

function timedOperations() {
  const operations: string[] = [];
  const time: NonNullable<Parameters<typeof resetSlotRepoToIdle>[4]>['time'] = (
    operation,
    execute,
  ) => {
    operations.push(operation);
    return execute();
  };
  return { operations, time };
}

function idleRepo(t: { after: (fn: () => void) => void }, prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  const origin = path.join(root, 'origin.git');
  initPrimaryRepo(repo, origin);
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const fetches = path.join(root, 'fetches');
  const upload = path.join(root, 'upload.sh');
  writeFileSync(
    upload,
    `#!/bin/sh\necho fetch >> ${shellQuote(fetches)}\nexec git-upload-pack "$@"\n`,
  );
  git(repo, 'config', 'remote.origin.uploadpack', `sh ${shellQuote(upload)}`);
  return { repo, fetched: () => existsSync(fetches) };
}

test('an idle slot on origin/main skips the destructive reset', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-unchanged-');
  const head = git(repo, 'rev-parse', 'HEAD');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'unchanged'), {}, undefined, 'main', { time });
  assert.equal(result.unchanged, true);
  assert.deepEqual(operations, ['idle-fetch']);
  assert.equal(fetched(), true, 'prepare still fetches');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
});

test('release reuses the fetched origin/main without reaching the remote', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-no-fetch-');
  const fetchedBase = git(repo, 'rev-parse', 'origin/main');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'remote advanced');
  git(repo, 'push', 'origin', 'main');
  git(repo, 'update-ref', 'refs/remotes/origin/main', fetchedBase);
  git(repo, 'checkout', '-qb', 'feat/done');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'no-fetch'), {}, undefined, 'main', {
    fetch: false,
    time,
  });
  assert.equal(result.unchanged, false);
  assert.deepEqual(operations, ['idle-inspect', 'idle-reset']);
  assert.equal(fetched(), false, 'no fetch reached the remote');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), fetchedBase, 'idle on the last fetched origin/main');
});

test('release fetches when the slot never fetched origin/main', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-never-fetched-');
  git(repo, 'remote', 'set-head', 'origin', '-d');
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  const { operations, time } = timedOperations();
  await reset(slotVars(repo, 'never-fetched'), {}, undefined, 'main', { fetch: false, time });
  assert.deepEqual(operations, ['idle-inspect', 'idle-fetch', 'idle-reset']);
  assert.equal(fetched(), true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
});

test('a slot on origin/main with an untracked file still resets, even when status hides it', async (t) => {
  const { repo } = idleRepo(t, 'idle-reset-not-idle-');
  git(repo, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(path.join(repo, 'scratch.txt'), 'x\n');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'not-idle'), {}, undefined, 'main', { time });
  assert.equal(result.unchanged, false);
  assert.deepEqual(operations, ['idle-fetch', 'idle-reset']);
  assert.equal(existsSync(path.join(repo, 'scratch.txt')), false);
});
