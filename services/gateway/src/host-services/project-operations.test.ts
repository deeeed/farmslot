// Real child processes: FARMSLOT_CLI points at a small script that writes the events a CLI would.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ProjectChildEvent, ProjectPlan } from '@farmslot/protocol';

const home = fs.mkdtempSync(path.join(tmpdir(), 'project-operations-'));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_GATEWAY_TOKEN = 'gateway-secret';
const cli = path.join(home, 'cli.sh');
process.env.FARMSLOT_CLI = cli;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const [{ ProjectOperations }, { projectsDueForCheck }, methods] = await Promise.all([
  import('./project-operations.js'),
  import('./pack-update-checks.js'),
  import('../methods/project-packs.js'),
]);

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const plan: ProjectPlan = {
  planId: 'plan-1',
  operationId: id(1),
  kind: 'import',
  pack: { name: 'team' },
  commits: [],
  projects: [{ name: 'app-farm', repoUrl: '', platform: 'cli', slots: 1 }],
  scripts: [],
  files: [],
  blockers: [],
  claimable: [],
  autoUpdateHook: false,
  notes: [],
  upToDate: false,
};

/** The next child runs `body`; `emit` appends one event and `$1` is the request file. */
function nextChild(body: string): void {
  fs.writeFileSync(
    cli,
    `#!/usr/bin/env bash\nshift 2\nevents="$(dirname "$1")/events.jsonl"\nemit() { printf '%s\\n' "$1" >> "$events"; }\n${body}\n`,
    { mode: 0o755 },
  );
}
const emit = (event: ProjectChildEvent) => `emit '${JSON.stringify(event)}'`;

async function until(check: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 5_000; !check(); await new Promise((r) => setTimeout(r, 20)))
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
}

function operations(t: TestContext, name: string) {
  const events: Array<{ state: string; steps: unknown[] }> = [];
  let farmChanges = 0;
  const manager = new ProjectOperations({
    root: path.join(home, name),
    timing: { watchMs: 40, killGraceMs: 200 },
    broadcast: (_event, payload) => events.push(payload as (typeof events)[number]),
    onFarmChanged: () => farmChanges++,
  });
  t.after(() => manager.stop());
  return { manager, events, farmChanges: () => farmChanges };
}

const source = { url: 'https://example.test/acme/farm' };
const request = { kind: 'import', source: source.url } as const;

test('a plan streams its steps, and an apply holds its projects until it ends', async (t) => {
  const { manager, events, farmChanges } = operations(t, 'stream');
  nextChild(
    `${emit({ type: 'step', label: 'fetched' })}\nsleep 0.4\nenv > "$(dirname "$1")/env"\n${emit({ type: 'planned', plan })}`,
  );
  manager.plan({ operationId: id(1), kind: 'import', source }, request);
  assert.throws(
    () => manager.plan({ operationId: id(2), kind: 'import', source }, request),
    /another import is running/,
  );
  await until(() => events.some(({ steps }) => steps.length === 1), 'the first step');
  assert.equal(manager.find(id(1))?.state, 'planning');
  await until(() => manager.find(id(1))?.state === 'planned', 'the plan');
  const env = fs.readFileSync(path.join(home, 'stream', id(1), 'env'), 'utf-8');
  assert.doesNotMatch(env, /gateway-secret/, 'pack code gets no gateway credential');
  assert.equal(farmChanges(), 0);
  assert.equal(manager.holds('app-farm'), false);

  assert.throws(() => manager.apply(id(1), { planId: 'other' }), /review again/);
  nextChild(
    `sleep 0.2\n${emit({ type: 'error', error: { code: 'PROJECT_BUSY', message: 'busy', runs: ['r1'] } })}\nexit 1`,
  );
  manager.apply(id(1), { planId: plan.planId });
  assert.equal(manager.holds('app-farm'), true);
  assert.equal(manager.holds('other'), false);
  await until(() => !manager.active, 'the refused apply');
  assert.equal(manager.holds('app-farm'), false, 'a failed apply releases admission');
  const refused = manager.find(id(1));
  assert.equal(refused?.state, 'planned', 'the same plan can be tried again');
  assert.deepEqual(refused?.error?.runs, ['r1']);

  const result = { pack: 'team', projects: ['app-farm'], slots: ['s1'], failures: [] };
  nextChild(emit({ type: 'applied', result }));
  manager.apply(id(1), { planId: plan.planId });
  await until(() => manager.find(id(1))?.state === 'done', 'the apply');
  assert.equal(manager.find(id(1))?.error, undefined);
  assert.equal(manager.apply(id(1), { planId: plan.planId }).state, 'done', 'a repeat is harmless');
  assert.equal(farmChanges(), 2);
});

test('a restarted gateway follows a running child, and reports one that vanished', async (t) => {
  const first = operations(t, 'restart').manager;
  nextChild(
    `${emit({ type: 'step', label: 'before restart' })}\nsleep 0.6\n${emit({ type: 'planned', plan })}`,
  );
  first.plan({ operationId: id(3), kind: 'import', source }, request);
  first.stop();
  const second = operations(t, 'restart').manager;
  second.start();
  assert.equal(second.active?.operationId, id(3));
  await until(() => second.find(id(3))?.state === 'planned', 'the adopted child');
  assert.equal(second.find(id(3))?.steps.length, 1);
  assert.deepEqual(second.find(id(3))?.source, source, 'a reload can fill the form again');

  nextChild('exit 7');
  second.plan({ operationId: id(4), kind: 'import', source }, request);
  await until(() => !second.active, 'the crash');
  const crashed = second.find(id(4));
  assert.equal(crashed?.state, 'failed');
  assert.match(crashed?.error?.message ?? '', /exit 7/);
});

test('the request boundary refuses what must not reach the child, without repeating it', () => {
  const plans = (value: object) => () =>
    methods.projectImport({ operationId: id(5), step: 'plan', source: value });
  for (const url of [
    'https://user:hunter2@example.test/acme/farm',
    '/etc',
    'http://example.test/hunter2/farm',
  ])
    assert.throws(plans({ kind: 'git', url }), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'SOURCE_REFUSED');
      assert.doesNotMatch(error.message, /hunter2|\/etc/);
      return true;
    });
  assert.throws(plans({ kind: 'git', url: source.url, ref: '--exec=x' }), { code: 'REF_MISSING' });
  const text = Buffer.from('plain text').toString('base64');
  assert.throws(plans({ kind: 'archive', name: 'a.zip', contentBase64: text }), {
    code: 'PACK_INVALID',
  });
  assert.throws(plans({ kind: 'directory', path: '/tmp' }), { code: 'INVALID_PARAMS' });
  assert.throws(() => methods.projectImport({ operationId: '../x', step: 'plan' }), {
    code: 'INVALID_PARAMS',
  });
  assert.throws(() => methods.projectUpdate({ operationId: id(6), step: 'apply', planId: 'p' }), {
    code: 'OPERATION_NOT_FOUND',
  });
});

test('only packs with a remote, checks on and an old answer are due', () => {
  const now = Date.parse('2026-12-31T12:00:00Z');
  const pack = { source: source.url, projects: ['a', 'b'], origin: { kind: 'git' as const } };
  const at = (hours: number) => ({
    lastAttemptAt: new Date(now - hours * 3_600_000).toISOString(),
    state: 'current' as const,
    remoteShas: {},
  });
  const due = projectsDueForCheck(
    {
      never: pack,
      fresh: { ...pack, projects: ['fresh'] },
      old: { ...pack, projects: ['old'] },
      off: { ...pack, projects: ['off'], preferences: { autoCheckUpdates: false } },
      archive: { ...pack, projects: ['archive'], origin: { kind: 'archive' } },
      legacy: { source: source.url, projects: ['legacy'] },
    },
    { fresh: at(5), old: at(7) },
    now,
  );
  assert.deepEqual(due, ['a', 'old', 'legacy']);
});
