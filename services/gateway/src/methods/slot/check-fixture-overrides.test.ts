// Fixture sync and `slot check` resolve a slot's fixture_overrides and vars through the same
// slot-config lookup: a synced overridden slot hashes clean, a changed slot var or a missing
// override file is reported, and the pack default never stands in for the override.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { computeFixturePlan } from '@farmslot/slot-config';

import type { ProjectVars, RawProjectJson, SlotVars } from '../../core/config.js';

import { checkFixtureSteps, fixtureSyncPaths } from './check.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'check-fixture-overrides-'));
after(() => rm(root, { recursive: true, force: true }));
const fixtures = path.join(root, 'pack', 'fixtures');
const repo = path.join(root, 'repo');
const home = path.join(root, 'home');
await mkdir(path.join(fixtures, 'runtime', 'wallets'), { recursive: true });
await mkdir(path.join(home, '.farmslot-dev', 'slot-fixtures'), { recursive: true });
await mkdir(repo, { recursive: true });
await writeFile(path.join(fixtures, 'runtime', 'wallet-fixture.json'), '{"account":"shared"}\n');
await writeFile(
  path.join(fixtures, 'runtime', 'wallets', 'slot-2.json'),
  '{"label":"{{wallet_label}}"}\n',
);
await writeFile(path.join(fixtures, 'runtime', 'notes.md'), 'notes for {{wallet_label}}\n');
await writeFile(
  path.join(home, '.farmslot-dev', 'slot-fixtures', 'notes.md'),
  'local {{wallet_label}}\n',
);
// An isolated farm root: check reads the domain sync recorded under its .farm-cache.
const farmRoot = path.join(root, 'farm');
for (const directory of ['scripts', 'services/gateway'])
  await mkdir(path.join(farmRoot, directory), { recursive: true });
await writeFile(path.join(farmRoot, 'CLAUDE.md'), '# Isolated check fixture farm\n');
await writeFile(path.join(farmRoot, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(farmRoot, 'services/gateway/package.json'), '{}');
const previousRoot = process.env.FARMSLOT_ROOT;
process.env.FARMSLOT_ROOT = farmRoot;
after(() => {
  if (previousRoot === undefined) delete process.env.FARMSLOT_ROOT;
  else process.env.FARMSLOT_ROOT = previousRoot;
});
const previousHome = process.env.HOME;
process.env.HOME = home;
after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

const projectJson: RawProjectJson = {
  name: 'pack',
  vars: { wallet_label: 'shared' },
  fixtures: {
    templates: [
      { src: 'runtime/wallet-fixture.json', dst: '{{runtime_dir}}/wallet-fixture.json' },
      { src: 'runtime/notes.md', dst: '{{runtime_dir}}/notes.md' },
    ],
  },
};
const projectVars: ProjectVars = {
  projectName: 'pack',
  projectConfig: path.join(root, 'pack', 'project.json'),
  projectFixturesDir: fixtures,
  projectTemplatesDir: path.join(root, 'pack', 'templates'),
  projectJson,
  runtimeDir: '.agent',
  artifactDir: '.task',
};

function slotVars(overrides: Partial<SlotVars>): SlotVars {
  return {
    slotId: 'mme-2',
    machine: os.hostname(),
    platform: 'cli',
    host: 'localhost',
    sshUser: 'test',
    osType: process.platform === 'darwin' ? 'darwin' : 'linux',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo,
    session: 'mme-2',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'test@localhost',
    remoteRepo: repo,
    projectName: 'pack',
    resourceVars: { slot_id: 'mme-2', platform: 'cli' },
    ...overrides,
  };
}

const overridden = slotVars({
  fixtureOverrides: {
    '{{runtime_dir}}/wallet-fixture.json': 'runtime/wallets/slot-2.json',
    '.agent/notes.md': '~/.farmslot-dev/slot-fixtures/notes.md',
  },
  templateVars: { wallet_label: 'hl-trader-2' },
});

/** What sync-fixtures.sh installs: the shared plan, copied into the slot checkout. */
async function sync(vars: SlotVars): Promise<void> {
  const plan = await computeFixturePlan({ slotVars: vars, projectVars });
  for (const file of plan.files) {
    await mkdir(path.dirname(path.join(repo, file.dst)), { recursive: true });
    await writeFile(path.join(repo, file.dst), file.content);
  }
}

const fixtureSteps = async (vars: SlotVars) =>
  (await checkFixtureSteps(vars, projectVars, projectJson)).filter((step) =>
    step.name.startsWith('fixture'),
  );

test('a synced overridden slot checks clean against its own files and vars', async () => {
  await sync(overridden);
  const steps = await fixtureSteps(overridden);
  assert.deepEqual(
    steps.map(({ name, status }) => ({ name, status })),
    [
      { name: 'fixture:.agent/wallet-fixture.json', status: 'pass' },
      { name: 'fixture:.agent/notes.md', status: 'pass' },
    ],
  );
  assert.match(steps[0].detail, /\(override slot-2\.json\)$/);
  assert.match(steps[1].detail, /\(override notes\.md\)$/);
});

test('the pack default reads as drift on an overridden slot, and a changed slot var too', async () => {
  await sync(slotVars({}));
  assert.deepEqual(
    (await fixtureSteps(overridden)).map((step) => step.status),
    ['warn', 'warn', 'warn'],
  );
  await sync(overridden);
  const relabeled = { ...overridden, templateVars: { wallet_label: 'hl-trader-3' } };
  assert.deepEqual(
    (await fixtureSteps(relabeled)).map((step) => step.status),
    ['warn', 'warn', 'warn'],
  );
});

test('a missing override file fails the check with an actionable message', async () => {
  const missing = slotVars({
    fixtureOverrides: { '.agent/wallet-fixture.json': 'runtime/wallets/absent.json' },
  });
  const [step] = await fixtureSteps(missing);
  assert.deepEqual(step, {
    name: 'fixture:.agent/wallet-fixture.json',
    status: 'fail',
    detail: `Slot mme-2 fixture override missing: ${path.join(fixtures, 'runtime/wallets/absent.json')}`,
  });
});

test('an override naming no fixture destination fails the check', async () => {
  const typo = slotVars({ fixtureOverrides: { '.agent/typo.json': 'runtime/notes.md' } });
  const [step] = await fixtureSteps(typo);
  assert.deepEqual(step, {
    name: 'fixture:overrides',
    status: 'fail',
    detail: 'Slot mme-2 fixture_overrides name no fixture destination: .agent/typo.json',
  });
});

test('check hashes the destination sync installs when fixture-path expansion differs', async () => {
  // Fixture paths keep an unresolved {{domain}} literal; plain expansion would collapse it to
  // `.agent/-notes.md` and hash a file sync never wrote.
  const overlayJson: RawProjectJson = {
    name: 'pack',
    vars: { wallet_label: 'shared' },
    fixtures: { templates: [{ dst: '{{runtime_dir}}/{{domain}}-notes.md' }] },
  };
  const overlayProject: ProjectVars = { ...projectVars, projectJson: overlayJson };
  const vars = slotVars({
    fixtureOverrides: { '.agent/{{domain}}-notes.md': 'runtime/notes.md' },
  });
  const plan = await computeFixturePlan({ slotVars: vars, projectVars: overlayProject });
  assert.deepEqual(
    plan.files.map((file) => file.dst),
    ['.agent/{{domain}}-notes.md'],
  );
  for (const file of plan.files) await writeFile(path.join(repo, file.dst), file.content);
  const steps = (await checkFixtureSteps(vars, overlayProject, overlayJson)).filter((step) =>
    step.name.startsWith('fixture'),
  );
  assert.deepEqual(
    steps.map(({ name, status }) => ({ name, status })),
    [{ name: 'fixture:.agent/{{domain}}-notes.md', status: 'pass' }],
  );
});

test('an override on a pack without a fixtures block fails the check like sync', async () => {
  const bare: RawProjectJson = { name: 'pack' };
  const bareProject: ProjectVars = { ...projectVars, projectJson: bare };
  const vars = slotVars({ fixtureOverrides: { '.agent/wallet.json': 'runtime/notes.md' } });
  await assert.rejects(computeFixturePlan({ slotVars: vars, projectVars: bareProject }), {
    code: 'FIXTURE_OVERRIDE_UNMATCHED',
  });
  const steps = (await checkFixtureSteps(vars, bareProject, bare)).filter(
    (step) => step.name === 'fixture:overrides',
  );
  assert.deepEqual(steps, [
    {
      name: 'fixture:overrides',
      status: 'fail',
      detail: 'Slot mme-2 fixture_overrides name no fixture destination: .agent/wallet.json',
    },
  ]);
});

test('an override that links out of the pack fails its fixture instead of the whole check', async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), 'check-fixture-outside-'));
  after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'secret.json'), '{}\n');
  await symlink(path.join(outside, 'secret.json'), path.join(fixtures, 'runtime', 'escape.json'));
  const vars = slotVars({
    fixtureOverrides: { '.agent/wallet-fixture.json': 'runtime/escape.json' },
  });
  const [step] = await fixtureSteps(vars);
  assert.equal(step.name, 'fixture:.agent/wallet-fixture.json');
  assert.equal(step.status, 'fail');
  assert.match(step.detail, /runtime\/escape\.json resolves outside /);
});

test('drift on a domain-dependent destination names the domain check judged it in', async () => {
  const overlayJson: RawProjectJson = {
    name: 'pack',
    fixtures: { templates: [{ dst: '{{runtime_dir}}/{{domain}}-wallet.json' }] },
  };
  const overlayProject: ProjectVars = { ...projectVars, projectJson: overlayJson };
  const vars = slotVars({
    domain: 'perps',
    fixtureOverrides: { '{{runtime_dir}}/{{domain}}-wallet.json': 'runtime/notes.md' },
  });
  // A prepare for another domain installed .agent/spot-wallet.json; check looks for perps.
  const [step] = (await checkFixtureSteps(vars, overlayProject, overlayJson)).filter((s) =>
    s.name.startsWith('fixture:'),
  );
  assert.deepEqual(step, {
    name: 'fixture:.agent/perps-wallet.json',
    status: 'warn',
    detail:
      ".agent/perps-wallet.json missing on worker (checked for domain perps, the slot's default; no other sync domain is recorded)",
  });
});

const domainPack: RawProjectJson = {
  name: 'pack',
  // A competing binding: sync's --domain wins over it, so check must too.
  vars: { wallet_label: 'shared', domain: 'perps' },
  fixtures: {
    templates: [
      { dst: '{{runtime_dir}}/{{domain}}-wallet.json' },
      { src: 'runtime/notes.md', dst: '{{runtime_dir}}/{{domain}}-notes.md' },
    ],
  },
};
const domainProject: ProjectVars = { ...projectVars, projectJson: domainPack };
// The slot default is perps; overrides are keyed by the expanded spot path and by the raw one.
const domainSlot = slotVars({
  domain: 'perps',
  fixtureOverrides: {
    '.agent/spot-wallet.json': 'runtime/wallets/slot-2.json',
    '{{runtime_dir}}/{{domain}}-notes.md': '~/.farmslot-dev/slot-fixtures/notes.md',
  },
});

/** What `sync-fixtures.sh --slot mme-2 --domain spot` installs, then records as `state`. */
async function syncSpot(t: { after: (fn: () => Promise<void>) => void }, record: string) {
  const plan = await computeFixturePlan({
    slotVars: domainSlot,
    projectVars: domainProject,
    extraVars: { domain: 'spot' },
  });
  for (const file of plan.files) await writeFile(path.join(repo, file.dst), file.content);
  const file = fixtureSyncPaths('mme-2').record;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, record);
  t.after(() => rm(file, { force: true }));
}

const domainSteps = async () =>
  (await checkFixtureSteps(domainSlot, domainProject, domainPack)).filter((step) =>
    step.name.startsWith('fixture'),
  );

test('a slot synced under a non-default domain checks clean despite a competing domain var', async (t) => {
  await syncSpot(t, '{"state":"applied","domain":"spot"}\n');
  assert.deepEqual(
    (await domainSteps()).map(({ name, status }) => ({ name, status })),
    [
      { name: 'fixture:.agent/spot-wallet.json', status: 'pass' },
      { name: 'fixture:.agent/spot-notes.md', status: 'pass' },
    ],
  );
  // Without the record, check judges the slot default and says so.
  await rm(fixtureSyncPaths('mme-2').record);
  const unmatched = (await domainSteps()).find((step) => step.name === 'fixture:overrides');
  assert.equal(
    unmatched?.detail,
    "Slot mme-2 fixture_overrides name no fixture destination: .agent/spot-wallet.json (checked for domain perps, the slot's default; no other sync domain is recorded)",
  );
});

test('a sync that stopped mid-copy is reported, and a corrupt record fails', async (t) => {
  await syncSpot(t, '{"state":"applying","domain":"spot"}\n');
  const [interrupted] = await domainSteps();
  assert.deepEqual(interrupted, {
    name: 'fixture:sync-record',
    status: 'warn',
    detail:
      'The last fixture sync of mme-2 stopped before every fixture was installed; they may be partial. Next: farmslot slot fixtures mme-2',
  });
  await writeFile(fixtureSyncPaths('mme-2').record, '{"state":"applied","domain":"../x"}');
  const [corrupt] = await domainSteps();
  assert.equal(corrupt.name, 'fixture:sync-record');
  assert.equal(corrupt.status, 'fail');
  assert.match(
    corrupt.detail,
    /^Unreadable fixture sync record .*mme-2\.json; checked for the slot's default domain/,
  );
});
