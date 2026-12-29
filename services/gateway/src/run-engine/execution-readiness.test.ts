// The gate runs here as it does on a local slot: real Git repositories, the real worker shell
// wrapper, and version-manager shims that resolve a pin from the directory they run in.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { Run, RuntimeCapabilityCatalogEntry } from '@farmslot/protocol';

import type { ProjectVars, SlotVars } from '../core/config.js';

// Capability catalogs come from the gateway's registry, which a unit process does not run.
let catalog: Pick<RuntimeCapabilityCatalogEntry, 'id' | 'availability'>[] = [];
let catalogReads = 0;
const registry = await import('../runtime-capabilities/registry-handle.js');
mock.module('../runtime-capabilities/registry-handle.js', {
  namedExports: {
    ...registry,
    runtimeCapabilityList: async () => {
      catalogReads++;
      return { capabilities: catalog };
    },
  },
});

const { makeVars } = await import('../runners/test-fixtures.js');
const { makeRun } = await import('./test-fixtures.js');
const {
  assertExecutionReadiness,
  ExecutionReadinessRefusal,
  readinessProbeCommand,
  readReadinessReport,
} = await import('./execution-readiness.js');

const INSTALLED = process.versions.node;
const MISSING = '26.15.1';
const shimRefusal = (tool: string) =>
  `echo 'No version is set for command ${tool}' >&2; echo 'Consider adding one of the following versions' >&2; exit 126`;

function slotFixture(t: TestContext, lockWaitSeconds = 0.4) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'execution-readiness-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const author = path.join(root, 'author');
  const repo = path.join(root, 'slot');
  const shims = path.join(root, 'asdf/shims');
  mkdirSync(shims, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const shim = (name: string, body: string) => {
    writeFileSync(path.join(shims, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(shims, name), 0o755);
  };
  shim(
    'node',
    `[ "$(cat .nvmrc 2>/dev/null)" = "v${INSTALLED}" ] && exec '${process.execPath}' "$@"\n${shimRefusal('node')}`,
  );
  shim('yarn', 'echo 4.14.1');
  shim('corepack', 'exit 126');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, author);
  const commit = (branch: string, nodePin: string, files: Record<string, string> = {}) => {
    git(author, 'checkout', '-q', '-B', branch);
    writeFileSync(path.join(author, '.nvmrc'), `v${nodePin}\n`);
    writeFileSync(
      path.join(author, 'package.json'),
      JSON.stringify({ packageManager: 'yarn@4.14.1', engines: { node: '>=18' } }),
    );
    writeFileSync(path.join(author, 'yarn.lock'), '');
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(author, file)), { recursive: true });
      writeFileSync(path.join(author, file), content);
    }
    git(author, 'add', '-A');
    git(author, 'commit', '-q', '--allow-empty', '-m', `${branch} pins ${nodePin}`);
    git(author, 'push', '-q', '-f', 'origin', branch);
    return git(author, 'rev-parse', 'HEAD');
  };
  commit('main', INSTALLED);
  git(root, 'clone', '-q', origin, repo);
  const vars: SlotVars = {
    ...makeVars({ slotId: 'fixture-slot', projectName: 'fixture' }),
    host: 'localhost',
    machine: 'fixture-node',
    repo,
    remoteRepo: repo,
    machineEnv: {},
  };
  const projectVars: ProjectVars = {
    projectName: 'fixture',
    projectConfig: path.join(root, 'project.json'),
    projectFixturesDir: path.join(root, 'fixtures'),
    projectTemplatesDir: path.join(root, 'templates'),
    runtimeDir: '.agent',
    artifactDir: '.agent/artifacts',
    projectJson: { command_env: { set: { ASDF_DATA_DIR: path.join(root, 'asdf') } } },
  };
  const steps: string[] = [];
  const admit = (
    overrides: Partial<Run> = {},
    remoteRef?: string,
    required?: true,
    readOnly?: boolean,
  ) =>
    assertExecutionReadiness({
      run: makeRun({ flowType: 'dev', transport: 'native', status: 'preparing', ...overrides }),
      vars,
      projectVars,
      defaultBranch: 'main',
      lockWaitSeconds,
      readOnly,
      ...(remoteRef ? { target: { remoteRef, ...(required ? { required } : {}) } } : {}),
      onStep: (detail) => steps.push(detail),
    });
  return { root, repo, git, commit, shim, steps, admit, vars, projectVars };
}

function refusal(...patterns: RegExp[]) {
  return (error: unknown) => {
    assert.ok(error instanceof ExecutionReadinessRefusal, String(error));
    assert.equal(error.failureKind, 'infra-readiness');
    assert.match(error.message, /no worker was started and the checkout was not changed/);
    for (const pattern of patterns) assert.match(error.message, pattern);
    return true;
  };
}

/** An index lock nothing will ever release, old enough for prepare's own cleanup to delete. */
function orphanLock(lock: string) {
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(lock, old, old);
}

/** A Git process that works in the checkout until the test ends, without opening its index lock. */
async function liveGitProcess(t: TestContext, repo: string) {
  const child = spawn('git', ['-C', repo, 'cat-file', '--batch'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  child.stdin.write('HEAD\n');
  await once(child.stdout, 'data');
}

test('a clean slot is admitted with its checkout untouched', async (t) => {
  const slot = slotFixture(t);
  const before = slot.git(slot.repo, 'status', '--porcelain=v2', '--branch');
  await slot.admit();
  assert.equal(slot.steps.length, 1);
  assert.match(slot.steps[0]!, /Index lock, worker toolchain and programs are ready/);
  assert.equal(slot.git(slot.repo, 'status', '--porcelain=v2', '--branch'), before);
});

test('an orphaned index lock is removed before the run is admitted', async (t) => {
  const slot = slotFixture(t);
  const lock = path.join(slot.repo, '.git/index.lock');
  orphanLock(lock);
  await slot.admit();
  assert.equal(existsSync(lock), false);
  assert.equal(slot.steps.length, 1);
});

test('an index lock beside a live Git process refuses every gated run and is left in place', async (t) => {
  const slot = slotFixture(t);
  const lock = path.join(slot.repo, '.git/index.lock');
  await liveGitProcess(t, slot.repo);
  orphanLock(lock);
  // What fleet readiness sees: Git itself is content while optional locks are off.
  execFileSync('git', ['status', '--porcelain'], {
    cwd: slot.repo,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  await assert.rejects(
    slot.admit(),
    refusal(/index\.lock is 36\d\ds old and no process has it open/, /remove the lock by hand/),
  );
  assert.ok(existsSync(lock), 'the gate never deletes a lock');
  assert.deepEqual(slot.steps, []);
});

test('a linked worktree is checked at its own resolved index lock', async (t) => {
  const slot = slotFixture(t);
  const linked = path.join(slot.root, 'linked');
  slot.git(slot.repo, 'worktree', 'add', '-q', '--detach', linked, 'origin/main');
  const lock = slot.git(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
  assert.ok(lock.includes('/.git/worktrees/'));
  await liveGitProcess(t, linked);
  orphanLock(lock);
  const probe = (repo: string) =>
    execFileSync(
      '/bin/sh',
      [
        '-c',
        readinessProbeCommand({
          repo,
          defaultBranch: 'none',
          programs: ['git'],
          packPins: '',
          lockWaitSeconds: 0,
        }),
      ],
      { encoding: 'utf8' },
    );
  assert.ok(probe(linked).includes(`\t${lock}\n`));
  assert.equal(probe(slot.repo).includes('lock\t'), false, 'a sibling worktree is not blocked');
});

test('a Git command that finishes in time does not block the run', async (t) => {
  const slot = slotFixture(t, 4);
  const lock = path.join(slot.repo, '.git/index.lock');
  writeFileSync(lock, '');
  const release = setTimeout(() => rmSync(lock), 600);
  t.after(() => clearTimeout(release));
  await slot.admit();
  assert.equal(slot.steps.length, 1);
});

test('a Node the default branch newly pins is refused before setup would need it', async (t) => {
  const slot = slotFixture(t);
  // Pushed after the slot last fetched: its own origin/main still has the installed version.
  const sha = slot.commit('main', MISSING);
  await assert.rejects(
    slot.admit(),
    refusal(
      /the default branch, used for setup and cleanup/,
      new RegExp(sha.slice(0, 12)),
      /cannot start Node v26\.15\.1 pinned by \.nvmrc \(exit 126: No version is set for command node\)/,
      /asdf install nodejs 26\.15\.1/,
    ),
  );
});

test("a Node only the run's target pins is refused while the default branch is fine", async (t) => {
  const slot = slotFixture(t);
  const sha = slot.commit('frozen', MISSING);
  const evalRun: Partial<Run> = {
    flowType: 'qa',
    engineState: {
      evalExperiment: {
        experimentId: 'fixture',
        experimentKey: 'fixture',
        experimentManifestPath: '/fixture/experiment.json',
        packagePath: '/fixture/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'fixture',
      },
    },
  };
  await assert.rejects(slot.admit(evalRun, sha), (error: unknown) => {
    refusal(/the run's target commit/, /v26\.15\.1 pinned by \.nvmrc/)(error);
    assert.doesNotMatch((error as Error).message, /used for setup and cleanup/);
    return true;
  });
  assert.equal(slot.git(slot.repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});

test('a package manager the pinned Node does not have is refused', async (t) => {
  const slot = slotFixture(t);
  slot.shim('yarn', shimRefusal('yarn'));
  await assert.rejects(
    slot.admit(),
    refusal(/yarn exited 126; expected 4\.14\.1 from package\.json packageManager/),
  );
  // Setup enables a package manager that this Node's Corepack already provides.
  slot.shim('corepack', '[ "$*" = "yarn --version" ] && echo 4.14.1');
  await slot.admit();
});

test('a package manager version Corepack has yet to download does not refuse the run', async (t) => {
  const slot = slotFixture(t);
  slot.shim(
    'yarn',
    `[ "$COREPACK_ENABLE_NETWORK" != 0 ] && [ "$COREPACK_ENABLE_DOWNLOAD_PROMPT" = 0 ] && echo 4.14.1`,
  );
  await slot.admit();
});

test('a commit resolves with every file its version tools read, beside the checkout', async (t) => {
  const slot = slotFixture(t);
  slot.commit('main', INSTALLED, {
    '.node-version': INSTALLED,
    '.yarnrc.yml':
      'yarnPath: "tools/yarn release.cjs" # pinned\nplugins:\n  - checksum: abc\n    path: tools/plugin-é.cjs\n    spec: "fixture"\n  - path: tools/absent.cjs\n',
    'tools/yarn release.cjs': '',
    'tools/plugin-é.cjs': '',
    '.yarn/plugins/plugin-ü.cjs': '',
  });
  writeFileSync(path.join(slot.root, '.tool-versions'), 'yarn 4.14.1\n');
  const reads = [
    '.node-version',
    'tools/yarn release.cjs',
    'tools/plugin-é.cjs',
    '.yarn/plugins/plugin-ü.cjs',
    '../.tool-versions',
  ];
  slot.shim(
    'yarn',
    `for file in ${reads.map((file) => `'${file}'`).join(' ')}; do [ -f "$file" ] || { echo "$file" >> '${slot.root}/absent'; exit 1; }; done\necho 4.14.1`,
  );
  await slot.admit();
  assert.equal(existsSync(path.join(slot.root, 'absent')), false);
  assert.deepEqual(
    readdirSync(slot.root).filter((entry) => entry.startsWith('.farmslot')),
    [],
  );
});

test('a commit the run names but nobody can supply is refused; a branch yet to exist is not', async (t) => {
  const slot = slotFixture(t);
  const absent = 'a'.repeat(40);
  await assert.rejects(
    slot.admit({}, absent, true),
    refusal(new RegExp(`target commit ${absent} is not in the checkout`)),
  );
  await slot.admit({}, 'refs/heads/feat/not-pushed-yet');
  assert.equal(slot.steps.length, 1);
});

test('a program the flow needs is refused by name', async (t) => {
  const slot = slotFixture(t);
  const output = execFileSync(
    '/bin/sh',
    [
      '-c',
      readinessProbeCommand({
        repo: slot.repo,
        defaultBranch: 'none',
        programs: ['git', 'farmslot-absent-program'],
        packPins: '',
      }),
    ],
    { encoding: 'utf8' },
  );
  assert.deepEqual(output.trim().split('\n'), [
    'missing\tfarmslot-absent-program',
    'unresolved\tmain',
    'done',
  ]);
});

test('browser and device availability is read only for a run that requires one', async (t) => {
  const slot = slotFixture(t);
  catalogReads = 0;
  catalog = [
    {
      id: 'browser-cdp',
      availability: { state: 'unavailable', reason: 'Slot does not configure resource browser' },
    },
  ];
  await slot.admit();
  assert.equal(catalogReads, 0);
  await assert.rejects(
    slot.admit({
      engineState: { slotCapabilityRequirements: { capabilityIds: ['browser-cdp'] } },
    }),
    refusal(/'browser-cdp' is unavailable: Slot does not configure resource browser/),
  );
  assert.equal(catalogReads, 1);
});

test('a pool provider root the recipe provider does not resolve from is refused before prepare', async (t) => {
  const slot = slotFixture(t);
  const write = (dir: string, manifest: object, files: Record<string, string> = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    for (const [file, content] of Object.entries(files))
      writeFileSync(path.join(dir, file), content);
  };
  const installed = path.join(slot.root, 'providers/1.2.3/lib/node_modules/@acme/harness');
  write(
    installed,
    { name: '@acme/harness', version: '1.2.3', exports: { './provider': './provider.mjs' } },
    { 'provider.mjs': 'export default {};\n' },
  );
  // A source checkout of an older release that does not export the provider.
  const source = path.join(slot.root, 'checkouts/harness');
  write(source, { name: '@acme/harness', version: '0.9.0', exports: { '.': './index.js' } });
  slot.projectVars.projectJson = {
    ...slot.projectVars.projectJson,
    recipe: {
      provider: {
        module: '@acme/harness/provider',
        package: '@acme/harness',
        root: { env: 'ACME_PACKAGE_ROOT' },
      },
    },
  };
  slot.vars.machineEnv = { ACME_PACKAGE_ROOT: source };
  await assert.rejects(
    slot.admit(),
    refusal(
      /PROVIDER_MISSING: @acme\/harness\/provider does not resolve from ACME_PACKAGE_ROOT=/,
      /@acme\/harness@0\.9\.0/,
      /pool\/fixture-node\.json/,
    ),
  );
  slot.vars.machineEnv = { ACME_PACKAGE_ROOT: installed };
  await slot.admit();
  assert.match(slot.steps.at(-1)!, /recipe provider and programs are ready/);
  // No root at all is refused like the recipe CLI refuses it, not skipped.
  const rootless: Record<string, string>[] = [{}, { ACME_PACKAGE_ROOT: '' }];
  for (const machineEnv of rootless) {
    slot.vars.machineEnv = machineEnv;
    await assert.rejects(
      slot.admit(),
      refusal(/SOURCE_ROOT_MISSING: ACME_PACKAGE_ROOT names no provider root/),
    );
  }
  // A project without a package provider root is not asked about one.
  slot.projectVars.projectJson = { command_env: slot.projectVars.projectJson.command_env };
  slot.vars.machineEnv = { ACME_PACKAGE_ROOT: source };
  await slot.admit();
  assert.match(slot.steps.at(-1)!, /^Index lock, worker toolchain and programs are ready/);
});

test('a run that only reads its commit needs a Node that starts and a free index, no runtime', async (t) => {
  const slot = slotFixture(t);
  const target = slot.commit('frozen', INSTALLED);
  // Setup's Node, the package manager, the recipe provider and the browser are all missing.
  slot.commit('main', MISSING);
  const yarnRan = path.join(slot.root, 'yarn-ran');
  slot.shim('yarn', `: > '${yarnRan}'\n${shimRefusal('yarn')}`);
  slot.projectVars.projectJson = {
    ...slot.projectVars.projectJson,
    recipe: {
      provider: {
        module: '@acme/harness/provider',
        package: '@acme/harness',
        root: { env: 'ACME_PACKAGE_ROOT' },
      },
    },
  };
  catalog = [{ id: 'browser-cdp', availability: { state: 'unavailable', reason: 'none' } }];
  const run: Partial<Run> = {
    engineState: { slotCapabilityRequirements: { capabilityIds: ['browser-cdp'] } },
  };
  await assert.rejects(slot.admit(run, target, true), ExecutionReadinessRefusal);
  assert.ok(existsSync(yarnRan));
  rmSync(yarnRan);
  await slot.admit(run, target, true, true);
  assert.equal(slot.steps.length, 1);
  assert.equal(existsSync(yarnRan), false, 'no package manager is run');

  await assert.rejects(
    slot.admit(run, 'c'.repeat(40), true, true),
    refusal(/is not in the checkout and could not be fetched/),
  );
  await assert.rejects(
    slot.admit(run, slot.commit('frozen', MISSING), true, true),
    refusal(/the run's target commit/, /cannot start Node v26\.15\.1/),
  );
  await liveGitProcess(t, slot.repo);
  orphanLock(path.join(slot.repo, '.git/index.lock'));
  await assert.rejects(slot.admit(run, target, true, true), refusal(/index\.lock is/));
});

test('a run outside the gate reads nothing from the slot', async (t) => {
  const slot = slotFixture(t);
  orphanLock(path.join(slot.repo, '.git/index.lock'));
  await slot.admit({ flowType: 'review-pr' });
  assert.deepEqual(slot.steps, []);
  assert.equal(readFileSync(path.join(slot.repo, '.git/index.lock'), 'utf8'), '');
});

test('a probe that never finished is a refusal, not an empty pass', () => {
  const slot = { slotId: 'fixture-slot', machine: 'fixture-node' };
  assert.deepEqual(readReadinessReport('done\n', slot).blockers, []);
  assert.match(readReadinessReport('', slot).blockers[0]!, /stopped before it finished/);
  assert.match(
    readReadinessReport(`toolchain\tmain\t${'a'.repeat(40)}\t\ndone\n`, slot).blockers[0]!,
    /could not be checked/,
  );
});
