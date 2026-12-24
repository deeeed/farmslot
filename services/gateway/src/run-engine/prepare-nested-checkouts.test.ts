// 7f0496ff: `main` ignores a cache directory that holds a clone, the older start ref does not. The
// real prepare runs against real Git here; only `df` is a stub, for the cross-volume refusal.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

// Slot commands keep the environment from load time, so the stub `df` goes on PATH first. While
// `crossVolume` exists it reports another device for the home that holds the retention directory.
const home = mkdtempSync(path.join(tmpdir(), 'prepare-nested-home-'));
const crossVolume = path.join(home, 'cross-volume');
writeFileSync(
  path.join(home, 'df'),
  `#!/bin/sh\ncase "$2" in '${home}'*) [ ! -e '${crossVolume}' ] || { printf 'Filesystem\\n/dev/other\\n'; exit; } ;; esac\nexec /bin/df "$@"\n`,
);
chmodSync(path.join(home, 'df'), 0o755);
process.env.HOME = home;
process.env.PATH = `${home}:${process.env.PATH}`;
after(() => rmSync(home, { recursive: true, force: true }));

await import('../core/hermetic-git.test-support.js');
await import('../core/private-pool.test-support.js');
// The shared fixture calls mock.module(...) and needs the module-mock test lane.
const { git, needsTmuxSandbox, slotFixture, slotPrepare } =
  await import('./start-ref-on-current-branch.test-support.js');
const { execOnSlot, loadSlotVars, readSlotField } = await import('../core/index.js');
const { slotGitMutations } = await import('../run-lifecycle/validation-run-commits.js');
const { ParkedWorkError } = await import('../host-services/parked-work.js');

const CACHE = '.skills-cache/metamask-skills';

async function historicalSlot(t: TestContext, label: string, port: number) {
  const slot = await slotFixture(t, label, false, port);
  const { slotRepo } = slot;
  const oldBase = await git(slotRepo, 'rev-parse', 'main');
  await git(slotRepo, 'branch', 'fix/old', oldBase);
  writeFileSync(path.join(slotRepo, '.gitignore'), '.skills-cache/\n');
  await git(slotRepo, 'add', '.gitignore');
  await git(slotRepo, 'commit', '-m', 'ignore the skills cache');
  await git(slotRepo, 'push', 'origin', 'main');
  const nested = path.join(slotRepo, CACHE);
  execFileSync('git', ['clone', '-q', path.join(slotRepo, '../origin.git'), nested]);
  writeFileSync(path.join(nested, 'README.md'), 'stashed edit\n');
  await git(nested, 'stash');
  writeFileSync(path.join(nested, 'README.md'), 'dirty edit\n');
  writeFileSync(path.join(nested, 'notes.md'), 'untracked notes\n');
  writeFileSync(path.join(nested, '.git/info/exclude'), 'build/\n');
  mkdirSync(path.join(nested, 'build'));
  writeFileSync(path.join(nested, 'build/out.bin'), 'ignored output\n');
  assert.equal(await git(slotRepo, 'status', '--porcelain'), '', 'main ignores the cache');
  const steps: string[] = [];
  const prepare = (forceNewBranch = false) =>
    slotPrepare(
      {
        slotId: slot.slotId,
        branch: forceNewBranch ? 'fix/new' : 'fix/old',
        prepareProfile: 'core',
        flowType: 'dev',
        ...(forceNewBranch ? { forceNewBranch } : {}),
      },
      (_event: string, payload: unknown) => steps.push(JSON.stringify(payload)),
      undefined,
      { startRef: { requestedRef: oldBase }, ...(forceNewBranch ? {} : { preserveBranch: true }) },
    );
  return { ...slot, oldBase, nested, steps, prepare };
}

const retainedPath = (steps: string[]) =>
  /Moved nested checkout \.skills-cache\/metamask-skills aside to (\S+); nothing was deleted/.exec(
    steps.join('\n'),
  )?.[1];

test(
  'a replay onto a base that does not ignore a nested clone moves it aside',
  needsTmuxSandbox,
  async (t) => {
    const slot = await historicalSlot(t, 'nested-replay', 48821);
    // The guard alone still refuses, and names what is in the way.
    const guarded = slotGitMutations(
      await loadSlotVars(slot.slotId),
      {},
      () => ({ defaultBranch: 'main', targetBranches: ['main', 'fix/old'] }),
      () => ['origin/main'],
      execOnSlot,
    );
    await assert.rejects(guarded('git checkout fix/old'), (error: unknown) => {
      assert.ok(error instanceof ParkedWorkError);
      assert.equal(error.code, 'PARKED_WORK_NESTED_WORKSPACE');
      assert.deepEqual(error.nestedCheckouts, [CACHE]);
      return true;
    });
    assert.equal(await git(slot.slotRepo, 'branch', '--show-current'), 'main');

    await slot.prepare();
    assert.equal(await git(slot.slotRepo, 'branch', '--show-current'), 'fix/old');
    assert.equal(await git(slot.slotRepo, 'rev-parse', 'HEAD'), slot.oldBase);
    assert.equal(existsSync(slot.nested), false);
    const retained = retainedPath(slot.steps);
    assert.ok(retained, 'the prepare log names where it went');
    assert.ok(retained.startsWith(path.join(home, 'slot-retained', slot.slotId)), retained);
    const kept = (file: string) => readFile(path.join(retained, file), 'utf8');
    assert.equal(await kept('README.md'), 'dirty edit\n');
    assert.equal(await kept('notes.md'), 'untracked notes\n');
    assert.equal(await kept('build/out.bin'), 'ignored output\n');
    assert.match(await git(retained, 'stash', 'list'), /stash@\{0\}/);
    const count = await readSlotField(slot.slotId, 'retained');
    assert.equal((count as { items: number }).items, 1);
  },
);

test('a new branch from the older base moves it aside too', needsTmuxSandbox, async (t) => {
  const slot = await historicalSlot(t, 'nested-fresh', 48822);
  await slot.prepare(true);
  assert.equal(await git(slot.slotRepo, 'rev-parse', 'HEAD'), slot.oldBase);
  assert.ok(existsSync(path.join(retainedPath(slot.steps)!, 'notes.md')));
});

test(
  'a clone that would cross a volume keeps its place and the checkout',
  needsTmuxSandbox,
  async (t) => {
    const slot = await historicalSlot(t, 'nested-volume', 48823);
    writeFileSync(crossVolume, '');
    t.after(() => rmSync(crossVolume, { force: true }));
    await assert.rejects(
      slot.prepare(),
      /Retain the nested checkout .*: \.skills-cache\/metamask-skills\. .*is not on the volume of/,
    );
    assert.equal(await git(slot.slotRepo, 'branch', '--show-current'), 'main');
    assert.ok(existsSync(path.join(slot.nested, 'notes.md')));
    assert.equal(existsSync(path.join(home, 'slot-retained', slot.slotId)), false);
  },
);
