import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import * as farm from '../run-lifecycle/slot-upkeep.test-support.js';

const store = await import('../runs/store.js');
const { IdleMainRefresher } = await import('./idle-main-refresh.js');
await store.loadAllRuns();

const MINUTE = 60_000;

test('only clean, merged, unowned idle slots move to main, and only once opted in', async () => {
  const names = ['behind', 'cookie', 'submodule', 'dirty', 'unpushed', 'pinned', 'busy', 'manual'];
  for (const name of names) farm.addCheckout(name);
  await writeFile(path.join(farm.repoOf('cookie'), '.watchman-cookie-host-1-1'), '');
  const parked = farm.repoOf('behind');
  farm.git(parked, 'checkout', '-qb', 'side');
  await farm.commitFile(parked, 'side.txt', 'parked\n');
  farm.git(parked, 'update-ref', 'refs/farmslot/parked/behind/key/one', 'HEAD');
  farm.git(parked, 'checkout', '-q', 'main');
  const refs = farm.parkedRefs(parked);
  await farm.advanceSubmodule('newer.txt');
  farm.git(farm.repoOf('submodule'), 'pull', '-q', 'origin', 'main');
  const main = await farm.advanceMain('newer-main.txt');
  await writeFile(path.join(farm.repoOf('dirty'), 'file.txt'), 'operator edit\n');
  farm.git(farm.repoOf('unpushed'), 'checkout', '-qb', 'wip');
  await farm.commitFile(farm.repoOf('unpushed'), 'wip.txt', 'unmerged\n');
  const pin = store.createRun({ flowType: 'dev', project: 'proof', ticketOrPr: 'pin' });
  store.updateRun(pin.id, { status: 'preparing', slotId: 'pinned' });
  const owner = store.createRun({ flowType: 'dev', project: 'proof', ticketOrPr: 'busy' });
  store.updateRun(owner.id, { status: 'monitoring', slotId: 'busy' });
  await farm.writeFleet({
    busy: { lifecycle: 'busy', phase: 'working', agent: 'working', current_run_id: owner.id },
    manual: { lifecycle: 'manual' },
  });
  const head = (name: string) => farm.git(farm.repoOf(name), 'rev-parse', 'HEAD');
  const before = Object.fromEntries(names.map((name) => [name, head(name)]));

  let now = 0;
  const events: string[] = [];
  const refresher = new IdleMainRefresher(
    (event) => events.push(event),
    () => now,
  );
  await refresher.check();
  now += 10 * 60 * MINUTE;
  assert.deepEqual(await refresher.check(), [], 'no refresh without opting in');
  assert.deepEqual(Object.fromEntries(names.map((name) => [name, head(name)])), before);

  await farm.configureProject({ refresh: { enabled: true, interval_min: 5 } });
  assert.deepEqual(await refresher.check(), [], 'one interval after opting in');
  now += 5 * MINUTE;
  assert.deepEqual((await refresher.check()).sort(), ['behind', 'cookie', 'submodule']);
  for (const name of ['behind', 'cookie', 'submodule']) {
    assert.equal(head(name), main, name);
    assert.equal(farm.git(farm.repoOf(name), 'status', '--porcelain'), '', name);
    assert.equal((await farm.statusRow(name)).lifecycle, 'ready', name);
  }
  assert.equal(farm.parkedRefs(parked), refs, 'parked snapshots are untouched');
  for (const name of ['dirty', 'unpushed', 'pinned', 'busy', 'manual'])
    assert.equal(head(name), before[name], `${name} is untouched`);
  assert.equal(farm.git(farm.repoOf('dirty'), 'status', '--porcelain'), 'M file.txt');
  assert.ok(events.includes('fleet.refresh.summary'));
  now += 5 * MINUTE;
  assert.deepEqual(await refresher.check(), [], 'slots already on main are not refreshed');
});

test('work that appears after the inspection is not reset', async () => {
  const repo = farm.addCheckout('raced');
  await farm.advanceMain('race.txt');
  await farm.writeFleet({});
  const { inspectSlotWorkspace } = await import('../methods/slot/workspace.js');
  const { fleetRefreshSlots } = await import('../methods/fleet-refresh.js');
  const expectedWorkspace = await inspectSlotWorkspace('raced');
  await writeFile(path.join(repo, 'file.txt'), 'edited meanwhile\n');
  await new Promise<void>((resolve, reject) => {
    const emit = (event: string) => event === 'fleet.refresh.summary' && resolve();
    const slots = [{ slotId: 'raced', mode: 'safe' as const, expectedWorkspace }];
    fleetRefreshSlots({ slots }, emit, { exactWorkspace: true }).catch(reject);
  });
  assert.equal(farm.git(repo, 'status', '--porcelain'), 'M file.txt');
  assert.equal((await farm.statusRow('raced')).lifecycle, 'ready', 'refused before any hold');
});
