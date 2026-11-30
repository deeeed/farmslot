// Fixture sync and `slot check` resolve a slot's fixture_overrides and vars through the same
// slot-config lookup: a synced overridden slot hashes clean, a changed slot var or a missing
// override file is reported, and the pack default never stands in for the override.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('a sync overlapping between record read and fixture hashing returns an inconclusive warning', async (t) => {
  await syncSpot(t, '{"state":"applied","domain":"spot","generation":"gen-1"}\n');
  const steps = await checkFixtureSteps(domainSlot, domainProject, domainPack, undefined, {
    beforeRemoteHash: async () => {
      // Simulate a concurrent perps sync mutating installed bytes and advancing the record.
      await writeFile(path.join(repo, '.agent/spot-wallet.json'), '{"mutated":"by-perps"}\n');
      await writeFile(
        fixtureSyncPaths('mme-2').record,
        '{"state":"applied","domain":"perps","generation":"gen-2"}\n',
      );
    },
  });
  assert.deepEqual(steps, [
    {
      name: 'fixture:sync-record',
      status: 'warn',
      detail:
        'A fixture sync of mme-2 overlapped this check; fixture comparison is inconclusive. Next: rerun slot check after sync finishes.',
    },
  ]);
});

test('an unreadable override reports a fixture failure without aborting checkFixtureSteps', async (t) => {
  const secretDir = await mkdtemp(path.join(os.tmpdir(), 'override-unreadable-'));
  const unreadableFile = path.join(secretDir, 'wallet.json');
  await writeFile(unreadableFile, '{"wallet":"secret"}\n', { mode: 0o000 });
  t.after(async () => {
    await import('node:fs/promises').then(({ chmod }) =>
      chmod(unreadableFile, 0o600).catch(() => {}),
    );
    await rm(secretDir, { recursive: true, force: true });
  });
  const brokenSlot = slotVars({
    fixtureOverrides: { '.agent/wallet-fixture.json': unreadableFile },
  });
  const steps = await checkFixtureSteps(brokenSlot, projectVars, projectJson);
  const failed = steps.find((step) => step.name === 'fixture:.agent/wallet-fixture.json');
  assert.ok(failed, `expected fixture failure step, got ${JSON.stringify(steps)}`);
  assert.equal(failed.status, 'fail');
  assert.match(failed.detail, /unreadable|EACCES|permission denied/i);
});

test('sync-fixtures.sh flock serializes competing stale-lock reclaimers without clobbering the winner', async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
  const scriptText = await readFile(path.join(repoRoot, 'scripts/sync-fixtures.sh'), 'utf8');
  const match = scriptText.match(/fixture_sync_lock_op\(\) \{[\s\S]*?\n {2}\}/);
  assert.ok(match, 'expected fixture_sync_lock_op helper in scripts/sync-fixtures.sh');

  const lockDir = await mkdtemp(path.join(os.tmpdir(), 'sync-fixtures-lock-race-'));
  t.after(() => rm(lockDir, { recursive: true, force: true }));
  const lockPath = path.join(lockDir, 'slot-1.lock');
  const readyFile = path.join(lockDir, 'ready');
  const releaseFile = path.join(lockDir, 'release');
  // Seed a stale lock pointing to this live PID with a mismatched lstart (simulates PID reuse).
  await symlink(`${process.pid}|Mon Jan  1 00:00:00 1990`, lockPath);

  const holderScript = `
set -euo pipefail
FIXTURE_SYNC_LOCK="$1"
READY_FILE="$2"
RELEASE_FILE="$3"
${match[0]}
if holder="$(fixture_sync_lock_op acquire)"; then
  printf '%s' "$$" > "$READY_FILE"
  for _ in $(seq 1 100); do
    [ -f "$RELEASE_FILE" ] && break
    sleep 0.05
  done
  fixture_sync_lock_op release
  echo "ACQUIRED:$$"
  exit 0
else
  echo "BUSY:$holder"
  exit 1
fi
`;
  const contenderScript = `
set -euo pipefail
FIXTURE_SYNC_LOCK="$1"
${match[0]}
if holder="$(fixture_sync_lock_op acquire)"; then
  fixture_sync_lock_op release
  echo "ACQUIRED:$$"
  exit 0
else
  echo "BUSY:$holder"
  exit 1
fi
`;
  const runChild = (script: string, args: string[]) => {
    const child = spawn('bash', ['-c', script, '_', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      child.on('close', (code) =>
        resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }),
      );
    });
    return { child, done };
  };

  const holder = runChild(holderScript, [lockPath, readyFile, releaseFile]);
  t.after(() => {
    try {
      holder.child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  });
  // Wait deterministically until the holder has reclaimed the stale/reused-PID lock.
  let winnerPid = '';
  for (let i = 0; i < 100; i++) {
    try {
      winnerPid = (await readFile(readyFile, 'utf8')).trim();
      if (winnerPid) break;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(winnerPid, 'holder failed to reclaim stale reused-PID lock');

  // While holder is alive and holding the lock, contender must fail with BUSY:<winnerPid>.
  const contender = runChild(contenderScript, [lockPath]);
  t.after(() => {
    try {
      contender.child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  });
  const loserResult = await contender.done;
  assert.equal(loserResult.code, 1);
  assert.equal(loserResult.stdout, `BUSY:${winnerPid}`);

  // Release holder and confirm clean exit + symlink cleanup.
  await writeFile(releaseFile, 'go\n');
  const winnerResult = await holder.done;
  assert.equal(winnerResult.code, 0);
  assert.equal(winnerResult.stdout, `ACQUIRED:${winnerPid}`);
  await assert.rejects(readlink(lockPath), { code: 'ENOENT' });
});
