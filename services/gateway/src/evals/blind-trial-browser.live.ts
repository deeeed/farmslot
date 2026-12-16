// Manual macOS proof: a real Chrome started inside a real trial seatbelt on the
// capsule CDP port, kept on retained dispatch, and stopped by capsule restore.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import { execLocal } from '../core/exec.js';

import { withBlindTrialBoundary, withTrialBrowserLock } from './blind-git.js';
import { startBlindTrialBrowser } from './blind-trial-browser.js';

const python = fileURLToPath(new URL('./blind-git.py', import.meta.url));

/** Runs one blind-git.py statement with the module bound to `blind`. */
function blindGit(statement: string): void {
  execFileSync(
    'python3',
    [
      '-c',
      `import pathlib, runpy, sys\nblind = runpy.run_path(sys.argv[1], run_name='fixture')\n${statement}`,
      python,
    ],
    { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  );
}

test(
  'a real Chrome starts inside the trial seatbelt on the capsule port and restore stops it',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-trial-browser-live-')));
    const capsule = path.join(root, '.farmslot-blind-evals/fixture/run-epoch');
    const restore = () =>
      blindGit(`blind['remove_worker_temp'](pathlib.Path(${JSON.stringify(capsule)}))`);
    let restored = false;
    // One hook, in order: restore stops the browser through the capsule's temp
    // link before the fixture holding that link is removed. A failed restore
    // keeps the fixture, so a browser it could not confirm stopped is findable.
    t.after(() => {
      try {
        if (!restored) restore();
      } catch (error) {
        throw new Error(`restore failed; fixture kept at ${root}`, { cause: error });
      }
      rmSync(root, { recursive: true, force: true });
    });

    mkdirSync(path.join(capsule, 'boundary'), { recursive: true });
    writeFileSync(path.join(capsule, 'state.json'), '{"originalIsDirectory":true}');
    blindGit(
      `blind['prepare_boundary']({'repo': ${JSON.stringify(root)}, 'siblingRepos': []}, pathlib.Path(${JSON.stringify(capsule)}))`,
    );
    const port = JSON.parse(readFileSync(path.join(capsule, 'state.json'), 'utf8')).browserCdpPort;
    assert.ok(Number.isInteger(port));
    const boundary = { capsule, baseSha: 'a'.repeat(40), browserCdpPort: port };
    const params = {
      port,
      inBoundary: (command: string, locked: boolean) => {
        const bounded = withBlindTrialBoundary(command, boundary);
        return locked ? withTrialBrowserLock(bounded, capsule) : bounded;
      },
      exec: (command: string, timeout: number) => execLocal(command, { timeout }),
    };
    const started = Date.now();
    assert.equal(await startBlindTrialBrowser(params), 'started');
    console.log(`started in ${Date.now() - started} ms on capsule port ${port}`);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    console.log(`browser ${(version as { Browser?: string }).Browser}`);
    assert.equal(await startBlindTrialBrowser(params), 'live');

    const temp = realpathSync(path.join(capsule, 'boundary/tmp'));
    const pid = Number(readFileSync(path.join(temp, 'farmslot-trial-browser/pid'), 'utf8'));
    // The browser runs inside the seatbelt, not handed off to LaunchServices.
    const sandboxed = execFileSync(
      'python3',
      [
        '-c',
        'import ctypes, sys; print(ctypes.CDLL("/usr/lib/libsandbox.dylib").sandbox_check(int(sys.argv[1]), None, 0))',
        String(pid),
      ],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(sandboxed, '1');

    restore();
    restored = true;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    // No helper outlives restore either: nothing runs with the trial profile.
    const profile = `--user-data-dir=${path.join(temp, 'farmslot-trial-browser/profile')}`;
    assert.equal(
      execFileSync('/bin/ps', ['-axww', '-o', 'command='], { encoding: 'utf8' }).includes(profile),
      false,
    );
    await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`));
  },
);

test(
  'host capture-helper socket is connectable through both /tmp aliases while writes, locks, and other sockets stay EPERM',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.capture-broker-live-')));
    const capsule = path.join(root, '.farmslot-blind-evals/fixture/run-epoch');
    t.after(() => {
      try {
        blindGit(`blind['remove_worker_temp'](pathlib.Path(${JSON.stringify(capsule)}))`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    mkdirSync(path.join(capsule, 'boundary'), { recursive: true });
    writeFileSync(path.join(capsule, 'state.json'), '{"originalIsDirectory":true}');
    blindGit(
      `blind['prepare_boundary']({'repo': ${JSON.stringify(root)}, 'siblingRepos': []}, pathlib.Path(${JSON.stringify(capsule)}))`,
    );
    const uid = process.getuid!();
    const hostSocket = `/tmp/capture-helper-${uid}.sock`;
    const hostLock = `/tmp/capture-helper-${uid}.lock`;
    const otherSocket = `/tmp/capture-helper-other-${process.pid}.sock`;
    const bindTemp = async (socketPath: string) => {
      const server = net.createServer((socket) => socket.destroy());
      t.after(
        () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      );
      server.listen(socketPath);
      await once(server, 'listening');
    };
    const ownsHostSocket = !existsSync(hostSocket);
    if (ownsHostSocket) await bindTemp(hostSocket);
    await bindTemp(otherSocket);
    const hostSocketExists = ownsHostSocket || existsSync(hostSocket);
    const probe = `
import assert from 'node:assert/strict';
import { chmodSync, linkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
const targets = ${JSON.stringify([hostSocket, `/private${hostSocket}`])};
for (const target of targets) {
  const outcome = await new Promise((resolve) => {
    const socket = net.connect(target);
    socket.once('connect', () => { socket.destroy(); resolve('connected'); });
    socket.once('error', (error) => resolve(error.code));
  });
  if (${JSON.stringify(ownsHostSocket)}) assert.equal(outcome, 'connected', target);
  else assert.notEqual(outcome, 'EPERM', target);
}
const otherError = await new Promise((resolve, reject) => {
  const socket = net.connect(${JSON.stringify(otherSocket)});
  socket.once('error', resolve).once('connect', () => {
    socket.destroy();
    reject(new Error('other capture-helper socket connected'));
  });
});
assert.equal(otherError.code, 'EPERM');
assert.throws(() => writeFileSync(${JSON.stringify(hostLock)}, 'x'), { code: 'EPERM' });
if (${JSON.stringify(hostSocketExists)}) {
  assert.throws(() => chmodSync(${JSON.stringify(hostSocket)}, 0o777), { code: 'EPERM' });
  assert.throws(() => unlinkSync(${JSON.stringify(hostSocket)}), { code: 'EPERM' });
  assert.throws(() => renameSync(${JSON.stringify(hostSocket)}, process.env.TMPDIR + '/moved-ch.sock'), { code: 'EPERM' });
  assert.throws(() => linkSync(${JSON.stringify(hostSocket)}, process.env.TMPDIR + '/linked-ch.sock'), { code: 'EPERM' });
}
`;
    const command = withBlindTrialBoundary(
      `exec ${shSingleQuote(process.execPath)} --input-type=module -e ${shSingleQuote(probe)}`,
      { capsule, baseSha: 'a'.repeat(40) },
    ).replace('/usr/bin/env -i', 'exec /usr/bin/env -i');
    const result = await execLocal(command, { timeout: 30_000 });
    assert.equal(result.exitCode, 0, result.stderr);
  },
);
