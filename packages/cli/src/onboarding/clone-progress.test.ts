import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildGitClonePlan,
  packCloneTarget,
  runGitClone,
  slotCloneTarget,
} from './clone-progress.js';

const CLONE_PROGRESS_MODULE = fileURLToPath(new URL('./clone-progress.ts', import.meta.url));

function createBareFileRepo(t: test.TestContext): { root: string; url: string } {
  const root = mkdtempSync(join(tmpdir(), 'fs-clone-progress-canary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const res = spawnSync('git', ['-c', 'user.email=a@example.com', '-c', 'user.name=A', ...args], {
      encoding: 'utf-8',
    });
    assert.equal(res.status, 0, res.stderr);
  };
  const src = join(root, 'src');
  git('init', '-q', '-b', 'main', src);
  writeFileSync(join(src, 'file.txt'), 'payload\n');
  git('-C', src, 'add', 'file.txt');
  git('-C', src, 'commit', '-q', '-m', 'seed');
  const bare = join(root, 'repo.git');
  git('clone', '-q', '--bare', src, bare);
  git('-C', bare, 'config', 'uploadpack.allowFilter', 'true');
  return { root, url: `file://${bare}` };
}

test('buildGitClonePlan and runGitClone cover TTY inherit, non-TTY inherit, and non-inherit (--json) modes without leaking credentials', () => {
  const secretTarget = slotCloneTarget(
    'https://token:ghp_SecretTokenNeverLog@example.test/repo.git',
    '/tmp/slot-1',
  );
  assert.deepEqual(buildGitClonePlan('inherit', secretTarget, true), {
    args: [
      'clone',
      '--progress',
      '--filter=blob:none',
      'https://token:ghp_SecretTokenNeverLog@example.test/repo.git',
      '/tmp/slot-1',
    ],
    statusLine: 'cloning repo into /tmp/slot-1 (blobless)',
  });
  assert.deepEqual(buildGitClonePlan('inherit', secretTarget, false), {
    args: [
      'clone',
      '--quiet',
      '--filter=blob:none',
      'https://token:ghp_SecretTokenNeverLog@example.test/repo.git',
      '/tmp/slot-1',
    ],
    statusLine: 'cloning repo into /tmp/slot-1 (blobless)',
  });
  assert.equal(
    buildGitClonePlan('inherit', secretTarget, false).statusLine?.includes('ghp_'),
    false,
  );

  for (const isTty of [true, false]) {
    assert.deepEqual(buildGitClonePlan([0, 2, 2], secretTarget, isTty), {
      args: [
        'clone',
        '--quiet',
        '--filter=blob:none',
        'https://token:ghp_SecretTokenNeverLog@example.test/repo.git',
        '/tmp/slot-1',
      ],
    });
  }

  const refTarget = slotCloneTarget('https://example.test/repo.git', '/tmp/slot-2', '/tmp/ref');
  assert.deepEqual(buildGitClonePlan('inherit', refTarget, false), {
    args: [
      'clone',
      '--quiet',
      '--reference-if-able',
      '/tmp/ref',
      '--dissociate',
      'https://example.test/repo.git',
      '/tmp/slot-2',
    ],
    statusLine: 'cloning repo into /tmp/slot-2 (reference /tmp/ref)',
  });

  const packEvents: string[] = [];
  runGitClone(
    'inherit',
    packCloneTarget('https://user:secret@example.test/pack.git', '/tmp/pack'),
    '/',
    (_cmd, args) => packEvents.push(args.join(' ')),
    (msg) => packEvents.push(msg),
    false,
  );
  assert.deepEqual(packEvents, [
    'cloning pack into /tmp/pack',
    'clone --quiet https://user:secret@example.test/pack.git /tmp/pack',
  ]);
});

test('real git clone over piped inherit stderr prints statusLine with zero carriage-return progress bursts', (t) => {
  const { root, url } = createBareFileRepo(t);
  const pipedDest = join(root, 'piped-clone');
  const script = `
    import { spawnSync } from 'node:child_process';
    import { pathToFileURL } from 'node:url';
    const mod = await import(pathToFileURL(process.env.CLONE_MOD).href);
    const target = mod.slotCloneTarget(process.env.CLONE_URL, process.env.CLONE_DEST);
    mod.runGitClone(
      'inherit',
      target,
      process.cwd(),
      (cmd, args, opts) => {
        const r = spawnSync(cmd, args, opts);
        if (r.status !== 0) process.exit(r.status ?? 1);
      },
      (msg) => process.stderr.write(msg + '\\n'),
    );
  `;
  const piped = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
    {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLONE_MOD: CLONE_PROGRESS_MODULE,
        CLONE_URL: url,
        CLONE_DEST: pipedDest,
      },
    },
  );
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(existsSync(join(pipedDest, '.git')), true);
  assert.match(
    piped.stderr,
    new RegExp(
      `cloning repo into ${pipedDest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(blobless\\)`,
    ),
  );
  assert.equal(
    piped.stderr.includes('\r'),
    false,
    `expected zero \\r on piped stderr, got: ${JSON.stringify(piped.stderr)}`,
  );
});

test('real git clone with forced isTty=true emits real carriage-return progress output', (t) => {
  const { root, url } = createBareFileRepo(t);
  const ttyDest = join(root, 'tty-clone');
  let ttyStderr = '';
  runGitClone(
    'inherit',
    slotCloneTarget(url, ttyDest),
    root,
    (cmd, args, opts) => {
      assert.equal(opts.stdio, 'inherit');
      const r = spawnSync(cmd, args, {
        cwd: opts.cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(r.status, 0, r.stderr);
      ttyStderr += r.stderr;
    },
    (msg) => {
      ttyStderr += `${msg}\n`;
    },
    true,
  );
  assert.equal(existsSync(join(ttyDest, '.git')), true);
  assert.equal(
    ttyStderr.includes('\r'),
    true,
    `expected real git --progress \\r output, got: ${JSON.stringify(ttyStderr)}`,
  );
});
