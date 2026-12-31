import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readPool } from './pool-config.js';
import { updatePool } from './pool-update.js';

test('a pool write starts from the file on disk, not from a copy read before setup', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pool.json');
  const pool = { machine: 'm', host: 'h', ssh_user: 'u', slots: [] };
  writeFileSync(file, JSON.stringify(pool));
  const readEarlier = readPool(file);
  // The gateway saves a setting while a slot is being set up.
  writeFileSync(file, JSON.stringify({ ...pool, max_parallel: 3 }));
  updatePool(file, readEarlier, (fresh) => {
    fresh.slots.push({ id: 'm-app-1', project: 'app', repo: '/r', session: 's' });
    return true;
  });
  const saved = JSON.parse(readFileSync(file, 'utf-8')) as {
    max_parallel?: number;
    slots: unknown[];
  };
  assert.equal(saved.max_parallel, 3);
  assert.equal(saved.slots.length, 1);
});
