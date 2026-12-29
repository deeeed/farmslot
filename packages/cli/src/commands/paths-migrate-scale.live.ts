/**
 * Manual proof that a migration larger than one JavaScript string runs in a small heap:
 * TSX_TSCONFIG_PATH=tsconfig.json node --max-old-space-size=1024 --import tsx --test \
 *   src/commands/paths-migrate-scale.live.ts
 */
import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { mkdir, mkdtemp, open, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths } from './paths-migrate.js';
import { fileIdentity } from './paths-migrate-io.js';

const ARCHIVED_RUNS = 500;

test('a session journal above the string limit plans, applies and rolls back', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'farm-migrate-scale-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const checkout = path.join(root, 'checkout');
  const write = async (file: string, bodies: Iterable<string>) => {
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(file, 'w');
    for (const body of bodies) await handle.write(body);
    await handle.close();
  };
  const session = path.join(home, 'native-sessions/sessions/large.journal');
  const row = `${JSON.stringify({ info: { cwd: `${home}/work` }, event: 'x'.repeat(1 << 20) })}\n`;
  await write(session, Array(600).fill(row));
  assert.ok((await stat(session)).size > constants.MAX_STRING_LENGTH);
  for (let index = 0; index < ARCHIVED_RUNS; index++)
    await write(path.join(home, `run-archive/run-${index}/proof.txt`), ['proof']);
  await mkdir(checkout);
  const options = {
    home,
    targetHome: path.join(root, 'renamed'),
    checkoutRoot: checkout,
    userHome: root,
    env: { HOME: root, GATEWAY_PORT: '65419', CANARY_HOME: path.join(root, 'canary') },
  };
  const before = await fileIdentity(session);
  for (const mode of ['plan', 'apply', 'rollback'] as const) {
    const started = performance.now();
    const plan = await migratePaths(options, mode);
    assert.deepEqual(plan.conflicts, []);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    t.diagnostic(`${mode}: ${seconds} s, ${plan.steps.length} steps`);
  }
  assert.deepEqual(await fileIdentity(session), before);
  t.diagnostic(`peak memory ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
});
