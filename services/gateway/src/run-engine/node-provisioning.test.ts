// The readiness gate against a sandboxed asdf data directory: real Git, the real worker shell and
// install program, and stub `asdf` and shims that resolve pins as asdf 0.19 and its plugin do.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type { ProjectVars, SlotVars } from '../core/config.js';
import { makeVars } from '../runners/test-fixtures.js';

import { assertExecutionReadiness, ExecutionReadinessRefusal } from './execution-readiness.js';
import { installableNodeVersion, nodeProvisionCommand } from './node-provisioning.js';
import { makeRun } from './test-fixtures.js';

/** Where Python is an asdf shim itself, the stub `asdf` could not run it. */
const PYTHON = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], {
  encoding: 'utf8',
}).trim();

/** A Node that reports the version it is installed as and otherwise is the test's own. */
const FAKE_NODE = `#!/bin/sh
version=$(basename "$(dirname "$(dirname "$0")")")
[ "$1" = --version ] && { echo "v$version"; exit; }
FAKE_NODE_VERSION="v$version" exec '${process.execPath}' -r "$(dirname "$0")/version.cjs" "$@"
`;
const FAKE_VERSION =
  "Object.defineProperty(process, 'version', { value: process.env.FAKE_NODE_VERSION });";

function asdfFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'node-provisioning-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asdf = path.join(root, 'asdf');
  const shims = path.join(asdf, 'shims');
  const installs = path.join(asdf, 'installs/nodejs');
  const calls = path.join(root, 'calls');
  const template = path.join(root, 'template');
  for (const dir of [shims, installs, template, path.join(asdf, 'plugins/nodejs')])
    mkdirSync(dir, { recursive: true });
  const script = (file: string, body: string) => {
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  };
  script(path.join(template, 'node'), FAKE_NODE);
  writeFileSync(path.join(template, 'version.cjs'), FAKE_VERSION);
  script(
    path.join(template, 'corepack'),
    `#!/bin/sh\n[ "$1" = enable ] && printf '#!/bin/sh\\necho 4.14.1\\n' > "$3/yarn" && chmod +x "$3/yarn"\n`,
  );
  const install = (version: string) =>
    execFileSync('cp', ['-R', template, path.join(installs, version, 'bin')], {
      env: { PATH: '/bin' },
    });
  mkdirSync(path.join(installs, '24.16.0'));
  install('24.16.0');
  // A package manager this install already has is never replaced.
  script(path.join(installs, '24.16.0/bin/yarn'), '#!/bin/sh\necho 4.14.1\n');
  // Loose like asdf: a bare 24.1 also matches 24.19.0.
  script(
    path.join(shims, 'asdf'),
    `#!/bin/sh
echo "$*" >> '${calls}'
case "$1" in
latest) printf '24.1.0\\n24.11.0\\n24.11.1\\n24.19.0\\n' | awk -v q="$3" 'index($0, q) == 1' | tail -n 1 | grep . || { echo "No compatible versions available (nodejs $3)" >&2; exit 1; } ;;
install) [ ! -e '${root}/broken' ] || { echo 'node-build: definition not found' >&2; exit 2; }
  [ ! -e '${root}/hang' ] || { sleep 60 & echo $! > '${root}/hung'; exit 0; }
  sleep 0.2; mkdir -p '${installs}'/"$3" && cp -R '${template}' '${installs}'/"$3"/bin ;;
reshim) : ;;
*) exit 9 ;;
esac
`,
  );
  const shim = (tool: string) =>
    script(
      path.join(shims, tool),
      `#!/bin/sh
[ "$1" != -e ] || echo probe >> '${root}/probes'
pin=$(awk '$1 == "nodejs" { print $2; exit }' .tool-versions 2>/dev/null)
if [ -z "$pin" ]; then
  pin=$(cat .nvmrc 2>/dev/null || cat .node-version); pin=\${pin#v}
  [ "$ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY" != latest_installed ] || pin=$(ls '${installs}' | grep "^$pin" | tail -n 1)
fi
[ -n "$pin" ] && [ -x '${installs}'/"$pin"/bin/${tool} ] || { echo 'No version is set for command ${tool}' >&2; exit 126; }
exec '${installs}'/"$pin"/bin/${tool} "$@"
`,
    );
  shim('node');
  shim('yarn');
  script(path.join(shims, 'python3'), `#!/bin/sh\nexec '${PYTHON}' "$@"\n`);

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
  const repo = path.join(root, 'slot');
  git(root, 'init', '-q', '-b', 'main', repo);
  const commit = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files))
      writeFileSync(path.join(repo, file), content);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'pins');
    return git(repo, 'rev-parse', 'HEAD');
  };
  const pkg = JSON.stringify({ packageManager: 'yarn@4.14.1' });
  // The older base pins a minor nobody installed; the default branch pins an installed one.
  const pinned = (files: Record<string, string>) => {
    const target = commit({ 'package.json': pkg, 'yarn.lock': '', ...files });
    for (const file of Object.keys(files)) git(repo, 'rm', '-q', file);
    commit({ '.nvmrc': 'v24.16.0\n' });
    git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return target;
  };
  const vars: SlotVars = {
    ...makeVars({ slotId: 'fixture-slot', projectName: 'fixture' }),
    host: 'localhost',
    machine: 'fixture-node',
    repo,
    remoteRepo: repo,
    machineEnv: {},
  };
  const set: Record<string, string> = {
    ASDF_DATA_DIR: asdf,
    ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY: 'latest_installed',
  };
  const projectVars: ProjectVars = {
    projectName: 'fixture',
    projectConfig: path.join(root, 'project.json'),
    projectFixturesDir: path.join(root, 'fixtures'),
    projectTemplatesDir: path.join(root, 'templates'),
    runtimeDir: '.agent',
    artifactDir: '.agent/artifacts',
    projectJson: { command_env: { set } },
  };
  const steps: string[] = [];
  const admit = (target: string) =>
    assertExecutionReadiness({
      run: makeRun({ flowType: 'dev', transport: 'native', status: 'preparing' }),
      vars,
      projectVars,
      defaultBranch: 'main',
      lockWaitSeconds: 0,
      target: { remoteRef: target, required: true },
      onStep: (detail) => steps.push(detail),
    });
  const asdfCalls = () =>
    existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [];
  /** The install program alone, with the environment the worker shell gives it. */
  const provision = async (version: string, seconds = 20) => {
    const child = spawn('/bin/sh', ['-c', nodeProvisionCommand(version, seconds)], {
      env: { ...process.env, ASDF_DATA_DIR: asdf, PATH: `${shims}:${process.env.PATH}` },
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    await once(child, 'close');
    return JSON.parse(stdout);
  };
  return { provision, root, asdf, installs, repo, git, set, steps, admit, pinned, asdfCalls };
}

function refusal(...patterns: RegExp[]) {
  return (error: unknown) => {
    assert.ok(error instanceof ExecutionReadinessRefusal, String(error));
    for (const pattern of patterns) assert.match(error.message, pattern);
    return true;
  };
}

test('a missing minor that an older base pins is installed beside the others', async (t) => {
  const slot = asdfFixture(t);
  const target = slot.pinned({ '.nvmrc': 'v24.11\n' });
  const before = slot.git(slot.repo, 'status', '--porcelain=v2', '--branch');
  await slot.admit(target);
  assert.deepEqual(slot.asdfCalls(), [
    'latest nodejs 24.11.',
    'install nodejs 24.11.1',
    'reshim nodejs 24.11.1',
  ]);
  assert.deepEqual(readdirSync(slot.installs).sort(), ['24.11.1', '24.16.0']);
  assert.ok(existsSync(path.join(slot.installs, '24.11.1/bin/yarn')), 'Corepack is enabled');
  assert.match(slot.steps[0]!, /Node 24\.11 is pinned but not installed on fixture-node/);
  assert.match(slot.steps[1]!, /Installed Node 24\.11\.1 on fixture-node/);
  assert.match(slot.steps[2]!, /worker toolchain and programs are ready/);
  assert.equal(slot.git(slot.repo, 'status', '--porcelain=v2', '--branch'), before);
  await slot.admit(target);
  assert.equal(slot.asdfCalls().length, 3, 'a ready slot installs nothing');
});

test('an exact .node-version pin is installed as written', async (t) => {
  const slot = asdfFixture(t);
  await slot.admit(slot.pinned({ '.node-version': '24.11.0\n' }));
  assert.deepEqual(slot.asdfCalls(), ['install nodejs 24.11.0', 'reshim nodejs 24.11.0']);
});

test('the pin installed is the one asdf obeys: .tool-versions over .nvmrc', async (t) => {
  const both = asdfFixture(t);
  await assert.rejects(
    both.admit(both.pinned({ '.tool-versions': 'nodejs 24.11.0\n', '.nvmrc': 'v24.19.0\n' })),
    refusal(/resolved v24\.11\.0; expected v24\.19\.0 from \.nvmrc/),
  );
  assert.deepEqual(both.asdfCalls(), ['install nodejs 24.11.0', 'reshim nodejs 24.11.0']);
});

test('a pin that names no installable version is refused without calling asdf', async (t) => {
  const slot = asdfFixture(t);
  await assert.rejects(
    slot.admit(slot.pinned({ '.nvmrc': 'lts/krypton\n' })),
    refusal(/cannot start Node lts\/krypton/, /neither major\.minor nor an exact version/),
  );
  assert.deepEqual(slot.asdfCalls(), []);
  for (const pin of ['24', '>=24.11', '24.x', '24.11; id', '24.11.1-rc.1', '', '../24.11'])
    assert.equal(installableNodeVersion(pin), undefined, pin);
});

test('a pin is read as written, and another blocker leaves asdf alone', async (t) => {
  const slot = asdfFixture(t);
  await assert.rejects(
    slot.admit(slot.pinned({ '.nvmrc': 'v24.1 1\n' })),
    refusal(/24\.1 1 from \.nvmrc is neither/),
  );
  const target = slot.pinned({ '.nvmrc': 'v24.11\n' });
  writeFileSync(path.join(slot.repo, '.git/index.lock'), '');
  await assert.rejects(slot.admit(target), refusal(/Git index lock/, /v24\.11 pinned by/));
  assert.deepEqual(slot.asdfCalls(), []);
});

test('a .node-version minor that another installed minor only resembles is refused', async (t) => {
  const slot = asdfFixture(t);
  await assert.rejects(
    slot.admit(slot.pinned({ '.node-version': '24.1\n' })),
    refusal(/resolved v24\.16\.0; expected 24\.1 from \.node-version/),
  );
});

test('an unresolvable pin refuses the run with the reason', async (t) => {
  const slot = asdfFixture(t);
  await assert.rejects(
    slot.admit(slot.pinned({ '.nvmrc': 'v24.99\n' })),
    refusal(
      /asdf install nodejs 24\.99/,
      /Node 24\.99 was not installed automatically: asdf latest nodejs 24\.99\. exited 1: No compatible versions/,
    ),
  );
  assert.deepEqual(readdirSync(slot.installs), ['24.16.0']);
});

test('a failed install and an absent plugin are named', async (t) => {
  const slot = asdfFixture(t);
  writeFileSync(path.join(slot.root, 'broken'), '');
  assert.match(
    (await slot.provision('24.11')).error,
    /asdf install nodejs 24\.11\.1 exited 2: node-build: definition not found/,
  );
  assert.deepEqual(readdirSync(slot.installs), ['24.16.0']);
  rmSync(path.join(slot.asdf, 'plugins/nodejs'), { recursive: true });
  assert.match((await slot.provision('24.11')).error, /asdf nodejs plugin is not installed in/);
});

test('an install the worker shell still does not select refuses after one more probe', async (t) => {
  const slot = asdfFixture(t);
  delete slot.set.ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY;
  await assert.rejects(
    slot.admit(slot.pinned({ '.nvmrc': 'v24.11\n' })),
    refusal(/Node 24\.11\.1 is installed, but .*DYNAMIC_STRATEGY=latest_installed/),
  );
  assert.equal(slot.asdfCalls().length, 3, 'one attempt');
  const probes = readFileSync(path.join(slot.root, 'probes'), 'utf8').trim().split('\n');
  assert.equal(probes.length, 4, 'both commits, before and after');
});

test('an install that hangs is stopped with everything it started', async (t) => {
  const slot = asdfFixture(t);
  writeFileSync(path.join(slot.root, 'hang'), '');
  assert.match((await slot.provision('24.11.0', 1)).error, /did not finish within the time limit/);
  const pid = Number(readFileSync(path.join(slot.root, 'hung'), 'utf8'));
  // Killed is enough: until its new parent reaps it, it can still be listed as a zombie.
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.match(stdout.trim(), /^(Z.*)?$/);
});

test('installs on one host take turns, and a held lock is reported', async (t) => {
  const slot = asdfFixture(t);
  const results = await Promise.all([slot.provision('24.11'), slot.provision('24.11')]);
  assert.deepEqual(results.map((fact) => fact.installed).sort(), [false, true]);
  assert.equal(slot.asdfCalls().filter((call) => call.startsWith('install')).length, 1);
  // An install that was there first keeps the package managers it has.
  const yarn = path.join(slot.installs, '24.16.0/bin/yarn');
  rmSync(yarn);
  assert.equal((await slot.provision('24.16.0')).installed, false);
  assert.equal(existsSync(yarn), false);
  // asdf's loose match would answer 24.1 with 24.19.0.
  assert.equal((await slot.provision('24.1')).version, '24.1.0');

  const lock = path.join(slot.asdf, '.asdf-nodejs-install.lock');
  appendFileSync(lock, '');
  const holder = spawn('python3', [
    '-c',
    'import fcntl,sys\nf=open(sys.argv[1],"a")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("held",flush=True)\nsys.stdin.read()',
    lock,
  ]);
  await once(holder.stdout, 'data');
  const blocked = await slot.provision('24.11', 0.3);
  holder.stdin.end();
  await once(holder, 'close');
  assert.match(blocked.error, /another Node install still holds .*\.asdf-nodejs-install\.lock/);
});
