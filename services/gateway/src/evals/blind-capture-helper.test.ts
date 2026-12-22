import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

const darwin = process.platform === 'darwin' || 'needs macOS /private/tmp';
const packageRoot = fileURLToPath(new URL('../../../../packages/capture-helper/', import.meta.url));
const builtHelper = ['native/capture-helper', '.build/release/capture-helper']
  .map((file) => path.join(packageRoot, file))
  .find((file) => existsSync(file));

/**
 * A prepared blind trial whose node service runs `helper` from a farm install,
 * or the file `helper` returns.
 */
function trial(t: TestContext, helper: (file: string) => string | void) {
  const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-capture-helper-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'farmslot-node-dev/packages/capture-helper/native');
  mkdirSync(installed, { recursive: true });
  const installedHelper = path.join(installed, 'capture-helper');
  const captureHelper = helper(installedHelper) ?? installedHelper;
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
  const prepare = (action: 'isolate' | 'boundary') =>
    execFileSync('/bin/sh', ['-c', buildBlindGitCommand(action, spec)], { env, timeout: 10_000 });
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
  return { capsule, captureHelper, own, run };
}

// Inside the trial: its broker socket as capture-helper binds it (BrokerServer.swift).
const probe = `
import json, os, shutil, socket
path = os.environ['CAPTURE_HELPER_SOCKET']
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen(1)
client = socket.socket(socket.AF_UNIX)
client.connect(path)
client.close()
server.close()
os.unlink(path)
print(json.dumps({
    'socket': path,
    'helper': os.environ.get('CAPTURE_HELPER_PATH'),
    'onPath': shutil.which('capture-helper'),
}))
`;

test(
  'a blind worker runs the node helper from its install and owns its broker',
  { skip: darwin !== true && darwin },
  (t) => {
    const { capsule, captureHelper, own, run } = trial(t, (file) => {
      writeFileSync(file, '#!/bin/sh\necho node-helper\n');
      chmodSync(file, 0o755);
    });
    const inside = (pane: Record<string, string> = {}) => {
      const result = run(`exec python3 -c ${q(probe)}`, pane);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as Record<string, string | null>;
    };
    const pane = path.join(own, 'pane-helper');
    writeFileSync(pane, '#!/bin/sh\n', { mode: 0o755 });

    const link = path.join(capsule, 'boundary/bin/capture-helper');
    assert.deepEqual(inside({ CAPTURE_HELPER_PATH: pane }), {
      socket: `${own}/broker/capture-helper.sock`,
      // The node's helper replaces the pane's.
      helper: captureHelper,
      onPath: link,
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

// The real binary: its own broker on the trial socket, and a session snapshot and timing sidecar
// saved in trial temp. Simulated frames need no Screen Recording permission.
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

test(
  'a node helper in shared temp is not linked into the trial',
  { skip: darwin !== true && darwin },
  (t) => {
    const shared = mkdtempSync('/private/tmp/fs-capture-helper-');
    t.after(() => rmSync(shared, { recursive: true, force: true }));
    const planted = path.join(shared, 'capture-helper');
    writeFileSync(planted, '#!/bin/sh\necho planted\n', { mode: 0o755 });
    // Named directly, in other letter case, and through a link in the farm install.
    for (const helper of [
      () => planted,
      () => planted.replace('/private/tmp/', '/private/TMP/'),
      (file: string) => symlinkSync(planted, file),
    ]) {
      const { capsule, run } = trial(t, helper);
      assert.equal(existsSync(path.join(capsule, 'boundary/bin/capture-helper')), false);
      assert.equal(run('echo "${CAPTURE_HELPER_PATH-none}"').stdout, 'none\n');
    }
  },
);
