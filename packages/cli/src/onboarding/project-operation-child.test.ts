import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProjectChildEvent, ProjectChildRequest } from '@farmslot/protocol';

import { git, type PackFarm, packFarm, packFiles } from './pack-operation.test-support.js';

const cli = fileURLToPath(new URL('../../bin/farmslot.mjs', import.meta.url));

type RequestOf<T> = T extends unknown ? Omit<T, 'eventsFile'> : never;

/** Runs the command the gateway runs, without blocking the Git server in this process. */
async function operate(
  t: TestContext,
  farm: PackFarm,
  request: RequestOf<ProjectChildRequest>,
): Promise<{ code: number | null; events: ProjectChildEvent[]; log: string }> {
  const eventsFile = join(farm.root, `${request.kind}-${Math.random()}.jsonl`);
  const requestFile = `${eventsFile}.request`;
  writeFileSync(requestFile, JSON.stringify({ ...request, eventsFile }));
  const child = spawn(process.execPath, [cli, 'internal', 'project-operation', requestFile], {
    env: { ...process.env, FARMSLOT_WORKSPACE: farm.ws.root },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill());
  let log = '';
  child.stderr.on('data', (chunk) => (log += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  const events = readFileSync(eventsFile, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as ProjectChildEvent);
  return { code, events, log };
}

test('the child plans, applies, checks and exports, and reports each through its events file', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  const operationId = '6d9f2f3e-0f6f-4c0e-9a53-1f6f3f1f2a10';
  const planned = await operate(t, farm, {
    kind: 'plan',
    operationId,
    request: { kind: 'import', source: pack.url },
  });
  const last = planned.events.at(-1);
  assert.equal(last?.type, 'planned', planned.log);
  if (last?.type !== 'planned') return;
  assert.equal(last.plan.operationId, operationId);
  assert.equal(existsSync(farm.project()), false);

  const stale = await operate(t, farm, { kind: 'apply', operationId, planId: 'other' });
  assert.equal(stale.code, 1);
  const refused = stale.events.at(-1);
  assert.equal(refused?.type === 'error' && refused.error.code, 'PLAN_STALE');

  const applied = await operate(t, farm, {
    kind: 'apply',
    operationId,
    planId: last.plan.planId,
    noSetup: true,
  });
  const result = applied.events.at(-1);
  assert.equal(applied.code, 0, applied.log);
  assert.deepEqual(result?.type === 'applied' && result.result.projects, ['app-farm']);
  assert.ok(applied.events.some(({ type }) => type === 'step'));

  // A slot somebody pointed at another repository, with a token in its URL.
  const [slot] = farm.pool().slots;
  git(slot.repo, 'remote', 'set-url', 'origin', 'https://bot:hunter2@example.test/acme/other.git');
  const again = await operate(t, farm, {
    kind: 'plan',
    operationId,
    request: { kind: 'import', source: pack.url },
  });
  const replanned = again.events.at(-1);
  assert.ok(replanned?.type === 'planned', again.log);
  const { planId } = replanned.plan;
  const partial = await operate(t, farm, { kind: 'apply', operationId, planId, noSetup: true });
  const failed = partial.events.at(-1);
  assert.ok(failed?.type === 'applied' && failed.result.failures.length === 1, partial.log);
  assert.match(failed.result.failures[0], /example\.test\/acme\/other/);
  assert.doesNotMatch(JSON.stringify(partial.events), /hunter2/);

  const next = pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await operate(t, farm, { kind: 'check', projects: ['app-farm'] });
  const checks = readFileSync(join(farm.root, 'home/state/pack-update-checks.json'), 'utf-8');
  assert.equal(JSON.parse(checks).packs.team.remoteShas['.'], next);
  assert.notEqual(git(pack.src, 'rev-parse', 'HEAD~1'), next);

  const out = join(farm.root, 'export.tar.gz');
  const exported = await operate(t, farm, { kind: 'export', project: 'app-farm', out });
  const archive = exported.events.at(-1);
  assert.ok(archive?.type === 'exported' && archive.result.files.includes('pack.json'));
  assert.ok(existsSync(out));
});
