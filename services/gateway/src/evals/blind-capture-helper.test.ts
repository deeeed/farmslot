import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

// Runs inside the trial: the host capture lock and the trial broker socket, as capture-helper
// opens them (CaptureAccess.swift, BrokerServer.swift), and what stays out of reach.
const probeScript = (hostBroker: string) => `
HOST_BROKER = ${JSON.stringify(hostBroker)}
import fcntl, json, os, socket
uid = os.getuid()
lock = '/tmp/capture-helper-%d.lock' % uid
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
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        # Another capture on this host may hold it: busy still proves the worker can wait for it.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)
def broker():
    path = os.environ['CAPTURE_HELPER_SOCKET']
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen(1)
    client = socket.socket(socket.AF_UNIX)
    client.connect(path)
    for s in [client, server]:
        s.close()
    os.unlink(path)
def host_broker():
    client = socket.socket(socket.AF_UNIX)
    client.connect(HOST_BROKER)
results = {
    'lock': attempt(hold),
    'lockRead': attempt(lambda: open(lock).read()),
    'lockUnlink': attempt(lambda: os.unlink(lock)),
    'lockRename': attempt(lambda: os.rename(lock, lock + '.moved')),
    'lockChmod': attempt(lambda: os.chmod(lock, 0o666)),
    'lockLink': attempt(lambda: os.link(lock, os.environ['TMPDIR'] + '/lock')),
    'sibling': attempt(lambda: os.close(os.open(lock + '.other', os.O_CREAT | os.O_RDWR, 0o600))),
    'listTmp': attempt(lambda: os.listdir('/private/tmp')),
    'broker': attempt(broker),
    'hostBroker': attempt(host_broker),
    'socket': os.environ['CAPTURE_HELPER_SOCKET'],
    'helper': os.environ.get('CAPTURE_HELPER_PATH'),
}
print(json.dumps(results))
`;

test(
  'a blind worker shares the host capture lock, runs its own broker and keeps only an executable helper',
  { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' },
  async (t) => {
    // A broker outside the trial, listening: the worker must not reach it.
    const outside = mkdtempSync('/private/tmp/fs-capture-host-');
    const hostBroker = path.join(outside, 'broker.sock');
    const server = createServer().listen(hostBroker);
    await once(server, 'listening');
    t.after(() => {
      server.close();
      rmSync(outside, { recursive: true, force: true });
    });
    // In the real home: macOS puts os.tmpdir() under /var/folders, which the profile denies writing.
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-capture-helper-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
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
      'user.email=f@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'base',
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
    };
    for (const action of ['isolate', 'boundary'] as const)
      execFileSync('/bin/sh', ['-c', buildBlindGitCommand(action, spec)], { env, timeout: 10_000 });
    const own = realpathSync(path.join(capsule, 'boundary/tmp'));
    t.after(() => rmSync(own, { recursive: true, force: true }));
    const helper = path.join(root, 'capture-helper');
    writeFileSync(helper, '#!/bin/sh\n', { mode: 0o644 });
    const probe = () => {
      const result = spawnSync(
        '/bin/sh',
        [
          '-c',
          withBlindTrialBoundary(`exec python3 -c ${q(probeScript(hostBroker))}`, {
            capsule,
            baseSha: spec.baseSha,
          }),
        ],
        {
          cwd: repo,
          env: { ...env, CAPTURE_HELPER_PATH: helper },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as Record<string, string | null>;
    };

    const { lock, helper: stale, ...rest } = probe();
    assert.ok(['ok', 'busy'].includes(lock!), `host capture lock: ${lock}`);
    assert.equal(stale, null, 'a non-executable node helper is dropped');
    assert.deepEqual(rest, {
      lockRead: 'ok',
      lockUnlink: 'EPERM',
      lockRename: 'EPERM',
      lockChmod: 'EPERM',
      lockLink: 'EPERM',
      sibling: 'EPERM',
      listTmp: 'EPERM',
      broker: 'ok',
      hostBroker: 'EPERM',
      socket: `${own}/broker/capture-helper.sock`,
    });
    chmodSync(helper, 0o755);
    assert.equal(probe().helper, helper, 'an executable node helper reaches the worker');
  },
);
