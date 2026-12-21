import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

const darwin = process.platform === 'darwin' || 'needs macOS sandbox-exec';
const packageRoot = fileURLToPath(new URL('../../../../packages/capture-helper/', import.meta.url));
const builtHelper = ['native/capture-helper', '.build/release/capture-helper']
  .map((file) => path.join(packageRoot, file))
  .find((file) => existsSync(file));

/** Runs blind-git.py from stdin as its main does, with `host_capture_locks` returning `locks`. */
const withLocks = (locks: string[]) => `
import json, sys
blind = {'__name__': 'fixture'}
exec(compile(sys.stdin.read(), 'blind-git.py', 'exec'), blind)
blind['host_capture_locks'] = lambda: ${JSON.stringify(locks)}
request = json.loads(sys.argv[1])
request.pop('action')
print(json.dumps(blind['boundary'](request)))
`;

/**
 * A prepared blind trial whose node service runs `helper` from a farm install it otherwise hides,
 * or the file `helper` returns.
 */
function trial(t: TestContext, helper: (file: string) => string | void, locks?: string[]) {
  // In a home of its own: worker_access_rules hides `~/farmslot-node-dev` but for named packages.
  const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-capture-helper-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'farmslot-node-dev/packages/capture-helper/native');
  mkdirSync(installed, { recursive: true });
  const installedHelper = path.join(installed, 'capture-helper');
  const captureHelper = helper(installedHelper) ?? installedHelper;
  writeFileSync(path.join(installed, 'capture-helper.sha256'), 'beside the admitted binary\n');
  const repo = path.join(root, 'checkout');
  mkdirSync(repo);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: os.tmpdir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=F',
    '-c',
    'user.email=f@x.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'b',
  );
  const capsule = path.join(root, '.farmslot-blind-evals/slot/run-epoch');
  const spec: BlindGitSpec = {
    repo,
    capsule,
    slotId: 'slot',
    slotEpoch: 1,
    runId: 'run',
    branch: 'eval/run',
    baseSha: git('rev-parse', 'HEAD'),
    referenceCommits: [],
    captureHelper,
  };
  const prepare = (action: 'isolate' | 'boundary') => {
    let command = buildBlindGitCommand(action, spec);
    // A disposable lock in place of the host's, so the test can link, replace and remove it.
    if (action === 'boundary' && locks) {
      assert.ok(command.includes('python3 - '));
      command = command.replace('python3 - ', `python3 -c ${q(withLocks(locks))} `);
    }
    execFileSync('/bin/sh', ['-c', command], { env, timeout: 10_000 });
  };
  prepare('isolate');
  prepare('boundary');
  const own = realpathSync(path.join(capsule, 'boundary/tmp'));
  t.after(() => rmSync(own, { recursive: true, force: true }));
  const run = (script: string, pane: Record<string, string> = {}) => {
    const result = spawnSync(
      '/bin/sh',
      ['-c', withBlindTrialBoundary(script, { capsule, baseSha: spec.baseSha })],
      { cwd: repo, env: { ...env, ...pane }, encoding: 'utf8', timeout: 20_000 },
    );
    assert.ifError(result.error);
    return result;
  };
  return { capsule, captureHelper, own, run, boundary: () => prepare('boundary') };
}

// Inside the trial: the host capture lock and the trial broker socket as capture-helper opens
// them (CaptureAccess.swift, BrokerServer.swift). Nothing here writes or moves the real lock.
const probe = (outsideBroker: string, sibling: string) => `
import fcntl, json, os, shutil, socket
lock = '/tmp/capture-helper-%d.lock' % os.getuid()
def attempt(action):
    try:
        action()
        return 'ok'
    except BlockingIOError:
        return 'busy'
    except PermissionError:
        return 'EPERM'
    except OSError as error:
        return 'errno %d' % error.errno
def hold():
    fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        # Another capture on this host may hold it: busy still proves the worker can wait for it.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)
def connect(path):
    client = socket.socket(socket.AF_UNIX)
    try:
        client.connect(path)
    finally:
        client.close()
def broker():
    path = os.environ['CAPTURE_HELPER_SOCKET']
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen(1)
    try:
        connect(path)
    finally:
        server.close()
        os.unlink(path)
helper = os.environ.get('CAPTURE_HELPER_PATH')
print(json.dumps({
    'lock': attempt(hold),
    'lockRead': attempt(lambda: open(lock).read()),
    # Opening for writing changes nothing; the profile refuses it before any byte moves.
    'lockWrite': attempt(lambda: os.close(os.open(lock, os.O_WRONLY | os.O_NOFOLLOW))),
    'listTmp': attempt(lambda: os.listdir('/private/tmp')),
    'broker': attempt(broker),
    'outsideBroker': attempt(lambda: connect(${JSON.stringify(outsideBroker)})),
    'socket': os.environ['CAPTURE_HELPER_SOCKET'],
    'helper': helper,
    'helperStat': attempt(lambda: os.stat(helper)) if helper else None,
    'onPath': shutil.which('capture-helper'),
    'sibling': attempt(lambda: open(${JSON.stringify(sibling)}).read()),
}))
`;

test(
  'a blind worker runs the node helper from its install, shares the host lock read-only and owns its broker',
  { skip: darwin !== true && darwin },
  async (t) => {
    // A broker outside the trial, listening: the worker must not reach it.
    const outside = mkdtempSync('/private/tmp/fs-capture-host-');
    const outsideBroker = path.join(outside, 'broker.sock');
    const server = createServer().listen(outsideBroker);
    await once(server, 'listening');
    t.after(() => {
      server.close();
      rmSync(outside, { recursive: true, force: true });
    });
    const { capsule, captureHelper, own, run } = trial(t, (file) => {
      writeFileSync(file, '#!/bin/sh\necho node-helper\n');
      chmodSync(file, 0o755);
    });
    const sibling = `${captureHelper}.sha256`;
    const inside = (pane: Record<string, string> = {}) => {
      const result = run(`exec python3 -c ${q(probe(outsideBroker, sibling))}`, pane);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as Record<string, string | null>;
    };
    const pane = path.join(own, 'pane-helper');
    writeFileSync(pane, '#!/bin/sh\n', { mode: 0o755 });

    const { lock, ...rest } = inside({ CAPTURE_HELPER_PATH: pane });
    assert.ok(['ok', 'busy'].includes(lock!), `host capture lock: ${lock}`);
    const link = path.join(capsule, 'boundary/bin/capture-helper');
    assert.deepEqual(rest, {
      lockRead: 'ok',
      lockWrite: 'EPERM',
      listTmp: 'EPERM',
      broker: 'ok',
      outsideBroker: 'EPERM',
      socket: `${own}/broker/capture-helper.sock`,
      // The node's helper replaces the pane's, and resolvers can stat it before running it.
      helper: captureHelper,
      helperStat: 'ok',
      onPath: link,
      // The install's other files stay hidden.
      sibling: 'EPERM',
    });
    assert.equal(run('capture-helper').stdout, 'node-helper\n');

    // A retained capsule whose node helper lost +x or went away falls back as if unlinked.
    chmodSync(captureHelper, 0o644);
    assert.equal(inside({ CAPTURE_HELPER_PATH: pane }).helper, pane);
    rmSync(captureHelper);
    assert.equal(inside({ CAPTURE_HELPER_PATH: pane }).helper, pane);
    // A trial prepared without a node helper keeps a pane's value only when it can run.
    unlinkSync(link);
    assert.equal(inside({ CAPTURE_HELPER_PATH: pane }).helper, pane);
    chmodSync(pane, 0o644);
    assert.equal(inside({ CAPTURE_HELPER_PATH: pane }).helper, null);
  },
);

// The real binary under the real profile: its own broker on the trial socket, the host lock held
// read-only, and a session snapshot and timing sidecar saved in trial temp. Simulated frames need
// no Screen Recording permission.
const record = `
import os, subprocess, sys
out = os.path.join(os.environ['TMPDIR'], 'farmslot-recipe-video-run')
os.makedirs(os.path.join(out, 'snapshot-1'))
env = dict(os.environ, CAPTURE_HELPER_TEST_INTERRUPT_AFTER_FRAMES=str(2**62),
           CAPTURE_HELPER_ALLOW_HEADLESS_BROKER='1', CAPTURE_HELPER_IDLE_TIMEOUT='0.2')
child = subprocess.Popen([os.environ['CAPTURE_HELPER_PATH'], 'record', '--framed', '--window-id', '1',
                          '--output', out + '/run.mp4'], stdin=subprocess.PIPE, stderr=subprocess.PIPE,
                         stdout=subprocess.DEVNULL, env=env, text=True)
log = []
for line in child.stderr:
    log.append(line)
    if '"record_ready"' in line:
        child.stdin.write('snapshot %s/snapshot-1/frame.png\\nstop\\n' % out)
        child.stdin.flush()
        break
child.stdin.close()
log += child.stderr.readlines()
sys.stdout.write(''.join(log))
sys.exit(child.wait())
`;

test(
  'a blind worker records with capture-helper and saves a session snapshot in its trial temp',
  {
    skip:
      darwin !== true
        ? darwin
        : !builtHelper &&
          'needs a built capture-helper: yarn workspace @farmslot/capture-helper build:native',
  },
  (t) => {
    const { own, run } = trial(t, (file) => copyFileSync(builtHelper!, file));
    const result = run(`exec python3 -c ${q(record)}`);
    if (/"capture_busy"/u.test(result.stdout)) return t.skip('another capture holds this host');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Code=513|capture access lock/u);
    const out = path.join(own, 'farmslot-recipe-video-run');
    assert.ok(existsSync(path.join(out, 'snapshot-1/frame.png')), result.stdout);
    assert.ok(existsSync(path.join(out, 'run.mp4.timing.json')), result.stdout);
  },
);

// What the worker can do to the capture lock, on a disposable one in a sibling shared-temp
// directory: read and flock it only, and nothing when it was not one plain file at generation.
const lockProbe = `
import fcntl, json, os, sys
lock, alias, own = sys.argv[1:4]
def attempt(action):
    try:
        action()
        return 'ok'
    except PermissionError:
        return 'EPERM'
    except OSError as error:
        return 'errno %d' % error.errno
def hold(path):
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)
print(json.dumps({
    'hold': attempt(lambda: hold(lock)),
    'alias': attempt(lambda: hold(alias)),
    'write': attempt(lambda: os.close(os.open(lock, os.O_WRONLY))),
    'linkOwn': attempt(lambda: os.link(lock, os.path.join(own, 'lock-link'))),
    'linkBeside': attempt(lambda: os.link(lock, lock + '.link')),
    'rename': attempt(lambda: os.rename(lock, os.path.join(own, 'lock-moved'))),
    'unlink': attempt(lambda: os.unlink(lock)),
}))
`;

test(
  'a blind worker may only read and flock the host capture lock, as a single plain file',
  { skip: darwin !== true && darwin },
  (t) => {
    const directory = mkdtempSync('/private/tmp/fs-capture-lock-');
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const lock = path.join(directory, 'capture-helper.lock');
    const alias = lock.replace(/^\/private\/tmp\//u, '/tmp/');
    const { own, run, boundary } = trial(t, () => {}, [lock, alias]);
    const probe = (setup?: () => void) => {
      if (setup) {
        rmSync(lock, { force: true });
        setup();
        boundary();
      }
      const result = run(`exec python3 -c ${q(lockProbe)} ${q(lock)} ${q(alias)} ${q(own)}`);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as Record<string, string>;
    };
    const denied = {
      write: 'EPERM',
      linkOwn: 'EPERM',
      linkBeside: 'EPERM',
      rename: 'EPERM',
      unlink: 'EPERM',
    };
    // Preparation creates it; the worker holds it by either name and changes nothing.
    assert.deepEqual(probe(), { hold: 'ok', alias: 'ok', ...denied });
    // The allowance names a plain file at that path: replaced by a link after generation, the
    // file it leads to stays denied.
    writeFileSync(`${lock}.secret`, 'other trial\n');
    rmSync(lock);
    symlinkSync(`${lock}.secret`, lock);
    const none = { hold: 'EPERM', alias: 'EPERM', ...denied };
    assert.deepEqual(probe(), none);
    // A second name at generation, or a link in its place, admits nothing.
    assert.deepEqual(
      probe(() => {
        writeFileSync(lock, '');
        linkSync(lock, `${lock}.extra`);
      }),
      none,
    );
    rmSync(`${lock}.extra`);
    assert.deepEqual(
      probe(() => {
        writeFileSync(`${lock}.extra`, '');
        symlinkSync(`${lock}.extra`, lock);
      }),
      none,
    );
  },
);

test(
  'a node helper in shared temp gets neither the link nor a read allowance',
  { skip: darwin !== true && darwin },
  (t) => {
    const shared = mkdtempSync('/private/tmp/fs-capture-helper-');
    t.after(() => rmSync(shared, { recursive: true, force: true }));
    const planted = path.join(shared, 'capture-helper');
    writeFileSync(planted, '#!/bin/sh\necho planted\n', { mode: 0o755 });
    const check = `
import json, os
def attempt(action):
    try:
        action()
        return 'ok'
    except PermissionError:
        return 'EPERM'
print(json.dumps({'helper': os.environ.get('CAPTURE_HELPER_PATH'),
                  'read': attempt(lambda: open(${JSON.stringify(planted)}).read())}))
`;
    const none = { helper: null, read: 'EPERM' };
    // Named directly, in other letter case, and through a link in the farm install.
    for (const helper of [
      () => planted,
      () => planted.replace('/private/tmp/', '/private/TMP/'),
      (file: string) => symlinkSync(planted, file),
    ]) {
      const { capsule, run } = trial(t, helper);
      assert.equal(existsSync(path.join(capsule, 'boundary/bin/capture-helper')), false);
      const result = run(`exec python3 -c ${q(check)}`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), none);
    }
  },
);
