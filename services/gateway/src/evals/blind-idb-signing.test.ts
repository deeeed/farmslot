import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

const toolPaths = new URL('../../../../packages/adapter-rn/src/tool-paths.ts', import.meta.url)
  .href;
const macOnly = { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' };
const udid = '00000000-0000-0000-0000-00000000FA4E';

// A stand-in for the fb-idb client: the same module layout, and the same `from ... import`
// copies of idb.common.constants taken at import time, which TMPDIR or cwd cannot redirect.
const fakeIdb: Record<string, string> = {
  'idb/__init__.py': '',
  'idb/common/__init__.py': '',
  'idb/cli/__init__.py': '',
  'idb/common/constants.py': `BASE_IDB_FILE_PATH = SHARED
IDB_PID_PATH = f"{BASE_IDB_FILE_PATH}/pid"
IDB_LOGS_PATH = f"{BASE_IDB_FILE_PATH}/logs"
IDB_STATE_FILE_PATH = f"{BASE_IDB_FILE_PATH}/state"
`,
  'idb/cli/main.py': `import json, os, socket, subprocess, sys
from idb.common.constants import BASE_IDB_FILE_PATH, IDB_LOGS_PATH, IDB_PID_PATH, IDB_STATE_FILE_PATH
def main():
    target = sys.argv[1]
    os.makedirs(BASE_IDB_FILE_PATH, exist_ok=True)
    os.makedirs(IDB_LOGS_PATH, exist_ok=True)
    log = IDB_LOGS_PATH + "/" + target
    previous = open(log).read() if os.path.exists(log) else ""
    with open(log, "a") as stream:
        stream.write("companion stderr\\n")
    with open(IDB_PID_PATH, "w") as stream:
        stream.write(str(os.getpid()))
    sock = os.path.join(BASE_IDB_FILE_PATH, target + "_companion.sock")
    if os.path.exists(sock):
        os.unlink(sock)
    server = socket.socket(socket.AF_UNIX)
    server.bind(sock)
    server.listen(1)
    client = socket.socket(socket.AF_UNIX)
    client.connect(sock)
    peer = server.accept()[0]
    client.sendall(b"ok")
    assert peer.recv(2) == b"ok"
    for value in [peer, client, server]:
        value.close()
    with open(IDB_STATE_FILE_PATH, "w") as stream:
        json.dump([{"udid": target, "path": sock}], stream)
    os.unlink(sock)
    # Real idb starts its companion detached, bound to the socket, and leaves it running.
    companion = subprocess.Popen([os.path.join(os.path.dirname(sys.executable), "idb_companion"),
                                  "--udid", target, "--grpc-domain-sock", sock],
                                 start_new_session=True,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
    print(json.dumps({"argv0": sys.argv[0], "previous": previous, "log": log, "socket": sock,
                      "state": IDB_STATE_FILE_PATH, "pid": IDB_PID_PATH,
                      "companion": companion.pid}))
`,
};

function capsuleFixture(t: TestContext, name: string) {
  // In the real home: macOS puts os.tmpdir() under /var/folders, which the profile denies.
  const root = realpathSync(mkdtempSync(path.join(os.homedir(), `.blind-${name}-`)));
  const capsule = path.join(root, '.farmslot-blind-evals/slot/run-epoch');
  const allocation = path.join(capsule, 'boundary/tmp');
  // One hook, allocation first: a failed preparation can leave its /private/tmp directory.
  t.after(() => {
    if (existsSync(allocation)) rmSync(realpathSync(allocation), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'checkout');
  const bin = path.join(root, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: os.tmpdir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base');
  const spec: BlindGitSpec = {
    repo,
    capsule,
    slotId: 'slot',
    slotEpoch: 1,
    runId: 'run',
    branch: 'eval/run',
    baseSha: git('rev-parse', 'HEAD'),
    referenceCommits: [],
  };
  const action = (name: 'isolate' | 'boundary' | 'restore', boundaryEnv: NodeJS.ProcessEnv = env) =>
    execFileSync('/bin/sh', ['-c', buildBlindGitCommand(name, spec)], {
      env: boundaryEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    });
  const prepare = (boundaryEnv: NodeJS.ProcessEnv = env) => {
    action('isolate', boundaryEnv);
    action('boundary', boundaryEnv);
    return realpathSync(allocation);
  };
  const blind = (script: string, seatbelt = true) => {
    const result = spawnSync(
      '/bin/sh',
      ['-c', withBlindTrialBoundary(script, { capsule, baseSha: spec.baseSha, seatbelt })],
      { cwd: repo, env, encoding: 'utf8', timeout: 20_000 },
    );
    assert.ifError(result.error);
    return result;
  };
  return { root, repo, bin, git, capsule, action, prepare, blind };
}

test(
  'blind idb keeps sockets, state and companion logs in the trial directory and never reaches /tmp/idb',
  macOnly,
  (t) => {
    const f = capsuleFixture(t, 'idb');
    // Another run's companion log, in a stand-in for shared /tmp/idb: the live one is never touched.
    const shared = mkdtempSync('/private/tmp/fs-idb-canary-');
    t.after(() => rmSync(shared, { recursive: true }));
    mkdirSync(path.join(shared, 'logs'));
    const staleLog = path.join(shared, 'logs', udid);
    writeFileSync(staleLog, '/var/folders/eval-harness/holdout answer\n');
    const staleTime = statSync(staleLog).mtimeMs;
    // A pipx-style virtualenv and launcher, as on the nodes: `#!/bin/sh` execs the venv Python.
    const venv = path.join(f.root, 'Library/Application Support/pipx/venvs/fb-idb');
    execFileSync('python3', ['-m', 'venv', '--without-pip', venv]);
    const python = path.join(venv, 'bin/python');
    const site = execFileSync(python, ['-c', 'import site; print(site.getsitepackages()[0])'], {
      encoding: 'utf8',
    }).trim();
    for (const [file, source] of Object.entries(fakeIdb)) {
      mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
      writeFileSync(path.join(site, file), source.replace('SHARED', JSON.stringify(shared)));
    }
    // Launchers preparation must skip come first on PATH: a Python that is gone, a directory,
    // and a program that exits 0 with output but is no Python.
    const broken = ['removed/bin/python', '/bin', '/bin/echo'].map((interpreter, index) => {
      const directory = path.join(f.root, `broken-${index}`);
      mkdirSync(directory);
      if (interpreter.startsWith('/')) {
        writeFileSync(path.join(directory, 'idb'), `#!${interpreter}\n`);
        chmodSync(path.join(directory, 'idb'), 0o755);
      } else launcher(path.join(directory, 'idb'), path.join(f.root, interpreter));
      return directory;
    });
    launcher(path.join(f.bin, 'idb'), python);
    const companion = path.join(venv, 'bin/idb_companion');
    // A shebang cannot name the venv Python: its path has a space.
    writeFileSync(companion, '#!/usr/bin/env python3\nimport time\ntime.sleep(60)\n');
    chmodSync(companion, 0o755);
    const own = f.prepare({
      ...process.env,
      PATH: [...broken, f.bin, process.env.PATH].join(':'),
      HOME: f.root,
    });
    // A checkout module named idb must not shadow the client.
    mkdirSync(path.join(f.repo, 'idb'));
    writeFileSync(path.join(f.repo, 'idb/__init__.py'), 'raise SystemExit("checkout idb")\n');
    const wrapper = path.join(f.capsule, 'boundary/bin/idb');
    assert.ok(existsSync(wrapper), 'the boundary installs an idb wrapper when the node has idb');
    assert.doesNotMatch(readFileSync(wrapper, 'utf8'), /\/tmp\/idb/u);

    // Under Seatbelt (dev and fix-bug trials), then without it (proof trials).
    const companions: number[] = [];
    t.after(() => {
      for (const pid of companions) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          // Already stopped.
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    });
    for (const seatbelt of [true, false]) {
      const result = f.blind(
        `test "$RECIPE_RN_IDB_PATH" = ${q(wrapper)} && "$RECIPE_RN_IDB_PATH" ${udid}`,
        seatbelt,
      );
      assert.equal(result.status, 0, result.stderr);
      const used = JSON.parse(result.stdout) as Record<string, string>;
      companions.push(Number(used.companion));
      assert.equal(used.argv0, 'idb');
      assert.equal(used.previous, seatbelt ? '' : 'companion stderr\n', 'only its own log');
      assert.deepEqual(used, {
        ...used,
        log: `${own}/idb/logs/${udid}`,
        state: `${own}/idb/state`,
        pid: `${own}/idb/pid`,
        socket: `${own}/broker/${udid}_companion.sock`,
      });
    }
    assert.equal(statSync(path.join(own, 'idb')).mode & 0o777, 0o700);
    assert.equal(
      readFileSync(path.join(own, 'idb/logs', udid), 'utf8'),
      'companion stderr\n'.repeat(2),
    );
    assert.deepEqual(readdirSync(path.join(own, 'broker')), []);

    // Shared /tmp/idb, both spellings: every probe is refused, existence included. Without
    // file-test-existence, mkdir answered EEXIST and access() succeeded for an existing directory.
    // The live directory gets only probes that cannot change it: mkdir runs only where it exists.
    const live = ['/tmp/idb', '/private/tmp/idb'];
    const existing = live.filter((directory) => existsSync(directory));
    const targets = [...live, ...live.map((directory) => `${directory}/logs/${udid}`)];
    const probe = f.blind(
      `exec /usr/bin/python3 -c ${q(`
import errno, json, os, sys
targets, existing = json.loads(sys.argv[1]), json.loads(sys.argv[2])
calls = {"stat": os.stat, "lstat": os.lstat, "list": os.listdir, "open": lambda p: open(p).close()}
results = {}
def attempt(label, call, target):
    try:
        call(target)
        results[label] = "ALLOWED"
    except OSError as error:
        results[label] = errno.errorcode[error.errno]
for target in targets:
    for name, call in list(calls.items()) + ([("mkdir", os.mkdir)] if target in existing else []):
        attempt(name + " " + target, call, target)
    results["access " + target] = os.access(target, os.F_OK)
for name in ["stat", "open"]:
    attempt(name + " stale log", calls[name], sys.argv[3])
print(json.dumps(results))
`)} ${q(JSON.stringify(targets))} ${q(JSON.stringify(existing))} ${q(staleLog)}`,
    );
    assert.equal(probe.status, 0, probe.stderr);
    const outcomes = JSON.parse(probe.stdout) as Record<string, string | boolean>;
    assert.equal(Object.keys(outcomes).length, targets.length * 5 + existing.length + 2);
    for (const [call, outcome] of Object.entries(outcomes))
      assert.equal(outcome, call.startsWith('access ') ? false : 'EPERM', call);
    assert.equal(readFileSync(staleLog, 'utf8'), '/var/folders/eval-harness/holdout answer\n');
    assert.equal(statSync(staleLog).mtimeMs, staleTime);
    assert.deepEqual(readdirSync(shared).sort(), ['logs']);
    assert.deepEqual(readdirSync(path.join(shared, 'logs')), [udid]);

    // Restoration stops the companions bound in its broker before removing the directory, and
    // nothing else that names a path there.
    // Started through sh, so that once killed it is reaped, not left a zombie of this test.
    const bystander = Number(
      execFileSync('/bin/sh', [
        '-c',
        `${q(process.execPath)} -e 'setTimeout(() => {}, 60_000)' ${q(`${own}/broker/${udid}_companion.sock`)} >/dev/null 2>&1 & echo $!`,
      ]),
    );
    companions.push(bystander);
    f.action('restore');
    assert.ok(running(bystander), 'an unrelated process naming the socket survives');
    assert.equal(existsSync(own), false);
    for (const pid of companions.slice(0, -1)) assert.ok(!running(pid), `companion ${pid} stopped`);
  },
);

test(
  'a node without idb gets no wrapper, and one whose idb cannot be redirected gets a refusal',
  {
    skip:
      macOnly.skip ||
      (['/opt/homebrew/bin/idb', '/usr/local/bin/idb'].some(existsSync) &&
        'this node has idb in a standard location'),
  },
  (t) => {
    const f = capsuleFixture(t, 'no-idb');
    const wrapper = path.join(f.capsule, 'boundary/bin/idb');
    // System directories only, and a home without ~/.local/bin or ~/Library/Python.
    f.prepare({ PATH: '/usr/bin:/bin', HOME: f.root });
    assert.equal(existsSync(wrapper), false);
    // Only a client whose Python is gone: neither PATH nor adapter-rn may fall back to it.
    launcher(path.join(f.bin, 'idb'), path.join(f.root, 'removed/bin/python'));
    f.action('boundary', { PATH: `${f.bin}:/usr/bin:/bin`, HOME: f.root });
    // adapter-rn, PATH and the override itself, under Seatbelt and in an unsandboxed proof trial.
    const resolve = `${q(process.execPath)} --import ${q(import.meta.resolve('tsx'))} --input-type=module -e ${q(
      `const { resolveMobileToolPath } = await import(${JSON.stringify(toolPaths)});
console.log(resolveMobileToolPath('idb'));`,
    )}`;
    for (const seatbelt of [true, false]) {
      const result = f.blind(
        `${resolve}; "$RECIPE_RN_IDB_PATH" list-targets; echo "status=$?"; idb list-targets`,
        seatbelt,
      );
      assert.equal(result.status, 1);
      assert.equal(result.stdout, `${realpathSync(wrapper)}\nstatus=1\n`, result.stderr);
      assert.equal(result.stderr.split('cannot run in this blind eval trial').length, 3);
    }
  },
);

test('a blind commit never signs, even when the operator enables commit.gpgsign', macOnly, (t) => {
  const f = capsuleFixture(t, 'gpgsign');
  // Any signing attempt reaches this program and fails the commit.
  const signer = path.join(f.bin, 'record-gpg');
  writeFileSync(signer, '#!/bin/sh\necho "signing attempted" >&2\nexit 1\n');
  chmodSync(signer, 0o755);
  f.git('config', 'commit.gpgsign', 'true');
  f.git('config', 'gpg.program', signer);
  f.git('config', 'gpg.format', 'openpgp');
  writeFileSync(path.join(f.root, '.gitconfig'), '[commit]\n\tgpgsign = true\n');
  f.prepare();
  const result = f.blind(
    'echo change > file.txt && git add file.txt && git commit -q -m change && git cat-file -p HEAD',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /signing attempted/u);
  assert.doesNotMatch(result.stdout, /gpgsig/u);
  assert.match(result.stdout, /\nchange\n$/u);
});

function launcher(file: string, python: string) {
  // The pipx launcher form: `#!/bin/sh`, then a line that execs the virtualenv Python.
  writeFileSync(
    file,
    `#!/bin/sh\n'''exec' '${python}' "$0" "$@"\n' '''\nimport sys\nfrom idb.cli.main import main\nsys.exit(main())\n`,
  );
  chmodSync(file, 0o755);
}

// Signal 0 also succeeds for a killed process its parent has not reaped yet.
function running(pid: number) {
  const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return state.stdout.trim() !== '' && !state.stdout.trim().startsWith('Z');
}
