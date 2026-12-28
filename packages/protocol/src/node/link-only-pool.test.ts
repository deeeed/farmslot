import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertNoLinkOnlySsh,
  linkOnlyPool,
  linkOnlyTarget,
  NODE_LINK_FLAG,
} from './link-only-pool.js';

test('a hand edit of a registered pool opens neither SSH, reviews nor a slot', () => {
  const edited = {
    machine: 'sam-mbp',
    registration: { state: 'active' },
    host: 'sam.local',
    ssh_user: 'sam',
    env: { KEEP: 'yes', [NODE_LINK_FLAG]: '0' },
    review_workspaces: { max_concurrent: 4 },
    slots: [{ id: 'sam-mbp-1', enabled: true, mode: 'dispatch' }],
  };
  assert.deepEqual(linkOnlyPool(edited), {
    ...edited,
    ...linkOnlyTarget('sam-mbp'),
    env: { KEEP: 'yes', [NODE_LINK_FLAG]: '1' },
    review_workspaces: { max_concurrent: 0 },
    slots: [{ id: 'sam-mbp-1', enabled: false, mode: 'disabled' }],
  });
});

test('a pool without a registration is not touched', () => {
  const pool = { machine: 'mini', host: 'mini.local', slots: [{ id: 'mini-1' }] };
  assert.equal(linkOnlyPool(pool), pool);
});

test('a pool that names no host gets the target that reaches nothing and keeps its slots', () => {
  const pool = { machine: 'vps', slots: [{ id: 'vps-1' }] };
  assert.deepEqual(linkOnlyPool(pool), { ...pool, ...linkOnlyTarget('vps') });
  const named = { ...pool, ssh_user: 'dev' };
  assert.deepEqual(linkOnlyPool(named), { ...named, host: linkOnlyTarget('vps').host });
});

test('no command line may name a link-only machine', () => {
  const { host, ssh_user } = linkOnlyTarget('sam-mbp');
  for (const argv of [
    ['ssh', '-t', `${ssh_user}@${host}`, 'true'],
    ['ssh', `dev@${host}`, 'true'],
    ['/bin/bash', '-c', `rsync -a x ${ssh_user}@${host}:/tmp`],
  ])
    assert.throws(() => assertNoLinkOnlySsh(argv), /sam-mbp.*never over SSH/u);
  assert.doesNotThrow(() => assertNoLinkOnlySsh(['ssh', 'op@mini.local', 'true']));
});
