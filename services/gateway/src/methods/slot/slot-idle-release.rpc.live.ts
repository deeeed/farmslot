import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Methods, type SlotPrepareResult, type SlotReleaseResult } from '@farmslot/protocol';

import { createNativeProofFixture } from '../../runtime/native-proof-fixture.live-support.js';

test(
  'release clears a stale ref lock without fetching and the next prepare advances',
  { timeout: 90_000 },
  async (t) => {
    assert.equal(
      spawnSync('/bin/sh', ['-c', 'command -v lsof']).status,
      0,
      'This live test requires lsof',
    );
    const root = mkdtempSync(path.join(tmpdir(), 'slot-idle-release-'));
    const tmuxSocket = path.join(root, 'tmux', `tmux-${userInfo().uid}`, 'default');
    let fixtureStarted = false;
    // Registered before the fixture, so it runs first: stop the tmux server prepare
    // starts on this proof's private socket before the fixture removes the socket dir.
    t.after(() => {
      if (existsSync(tmuxSocket)) {
        const stop = spawnSync('tmux', ['-S', tmuxSocket, 'kill-server'], { encoding: 'utf8' });
        // A server that already exited leaves its socket behind; anything else fails cleanup.
        if (stop.status !== 0 && !/no server running|error connecting to/u.test(stop.stderr))
          throw new Error(`tmux kill-server failed: ${stop.stderr || stop.error}`);
      }
      if (!fixtureStarted) rmSync(root, { recursive: true, force: true });
    });
    // Keep the gateway, tmux, and Git config private to this proof.
    for (const key of Object.keys(process.env)) {
      if (/^(FARMSLOT_|GIT_)/.test(key) || key === 'TMUX' || key === 'TMUX_PANE')
        delete process.env[key];
    }
    const status = path.join(root, 'status.json');
    Object.assign(process.env, {
      NODE_TEST_CONTEXT: '1',
      FARMSLOT_ROOT: root,
      FARMSLOT_HOME: path.join(root, 'home'),
      FARMSLOT_TEST_STATUS_FILE: status,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      TMUX_TMPDIR: path.join(root, 'tmux'),
    });

    const slotId = 'proof-slot';
    const repo = path.join(root, 'slot');
    const origin = path.join(root, 'origin.git');
    for (const dir of ['pool', 'projects/proof', 'tmux']) {
      mkdirSync(path.join(root, dir), { recursive: true });
    }
    const source = new URL('../../../../../', import.meta.url);
    for (const name of [
      'scripts',
      'packages',
      'services',
      'node_modules',
      'package.json',
      'CLAUDE.md',
    ]) {
      symlinkSync(fileURLToPath(new URL(name, source)), path.join(root, name));
    }
    writeFileSync(
      path.join(root, 'projects/proof/project.json'),
      JSON.stringify({
        name: 'proof',
        default_branch: 'main',
        repo_url: origin,
        prepare: { profiles: { core: { phases: ['git'] } } },
      }),
    );
    writeFileSync(
      path.join(root, 'pool/fixture.json'),
      JSON.stringify({
        machine: 'proof',
        host: 'localhost',
        ssh_user: userInfo().username,
        os: process.platform,
        platform: 'cli',
        project: 'proof',
        slots: [{ id: slotId, repo, session: slotId, enabled: true, mode: 'dispatch' }],
      }),
    );
    writeFileSync(
      status,
      JSON.stringify({
        slots: [
          { slot: slotId, machine: 'proof', project: 'proof', lifecycle: 'ready', slot_epoch: 1 },
        ],
      }),
    );

    const { git, initPrimaryRepo } = await import('./slot-tracking-reset.test-support.js');
    const { shellQuote } = await import('../../core/tmux.js');
    initPrimaryRepo(repo, origin);
    git(repo, 'remote', 'set-head', 'origin', 'main');
    const cached = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '--allow-empty', '-qm', 'origin advanced');
    git(repo, 'push', '-q', 'origin', 'main');
    const advanced = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'reset', '-q', '--hard', cached);
    git(repo, 'update-ref', 'refs/remotes/origin/main', cached);

    const fetches = path.join(root, 'fetches');
    const upload = path.join(root, 'upload.sh');
    writeFileSync(upload, `#!/bin/sh\ntouch ${shellQuote(fetches)}\nexec git-upload-pack "$@"\n`);
    git(repo, 'config', 'remote.origin.uploadpack', `sh ${shellQuote(upload)}`);
    const lock = path.join(
      repo,
      git(repo, 'rev-parse', '--git-path', 'refs/remotes/origin/main.lock'),
    );
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    fixtureStarted = true;
    const { client } = await createNativeProofFixture(t, root);
    const release = await client.call<SlotReleaseResult>(Methods.SLOT_RELEASE, { slotId });
    assert.equal(release.released, true);
    assert.equal(existsSync(fetches), false, 'release does not reach origin');
    assert.equal(existsSync(lock), false, 'release clears the lock');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), cached);
    assert.equal(git(repo, 'rev-parse', 'origin/main'), cached);

    const prepare = await client.call<SlotPrepareResult>(Methods.SLOT_PREPARE, {
      slotId,
      branch: 'main',
      prepareProfile: 'core',
    });
    assert.equal(prepare.prepared, true);
    assert.equal(existsSync(fetches), true, 'prepare reaches origin');
    assert.equal(git(repo, 'rev-parse', 'origin/main'), advanced);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), advanced);
    assert.equal(
      spawnSync('tmux', ['-S', tmuxSocket, 'has-session', '-t', slotId]).status,
      0,
      'prepare starts the slot session on the private tmux socket',
    );
    console.log(
      JSON.stringify({ release: release.released, cached, prepare: prepare.prepared, advanced }),
    );
  },
);
