import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { usesNodeLink } from './node-link-policy.js';

test('every remote machine uses its node link unless its pool turns that off', (t) => {
  const pools = mkdtempSync(path.join(os.tmpdir(), 'node-link-policy-'));
  const saved = process.env.FARMSLOT_POOL_DIR;
  process.env.FARMSLOT_POOL_DIR = pools;
  t.after(() => {
    if (saved === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = saved;
    rmSync(pools, { recursive: true, force: true });
  });
  const uses = (machine: string, host: string | undefined, setting?: string) => {
    const env = setting === undefined ? {} : { FARMSLOT_NODE_LINK_ENABLED: setting };
    const pool = { machine, ...(host ? { host, ssh_user: 'dev' } : {}), env, slots: [] };
    writeFileSync(path.join(pools, `${machine}.json`), JSON.stringify(pool));
    return usesNodeLink(machine);
  };
  assert.equal(uses('unset', 'node.invalid'), true);
  assert.equal(uses('no-host', undefined), true);
  assert.equal(uses('on', 'node.invalid', '1'), true);
  assert.equal(uses('off', 'node.invalid', '0'), false);
  assert.equal(uses('loopback', 'localhost'), false, 'this host runs its slots itself');
  assert.equal(usesNodeLink('no-pool'), false);
});
