// Manual macOS proof: a real Chrome started inside a real trial seatbelt on the
// capsule CDP port, kept on retained dispatch, and stopped by capsule restore.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
