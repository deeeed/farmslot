// lib/fixture-install.py: the batched install sync-fixtures.sh runs on the slot's machine.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const installer = fileURLToPath(new URL('../lib/fixture-install.py', import.meta.url));

function fixture(t) {
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(repo);
  fs.mkdirSync(outside);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  const pack = (files) => {
    const lines = files.map(({ dst, content = dst, mode = 0o644 }, index) => {
      const staged = path.join(root, `staged-${index}`);
      fs.rmSync(staged, { force: true });
      fs.writeFileSync(staged, content);
      fs.chmodSync(staged, mode);
      return `${dst}\t${staged}\n`;
    });
    const manifest = path.join(root, 'manifest');
    fs.writeFileSync(manifest, lines.join(''));
    return execFileSync('python3', ['-I', installer, 'pack', manifest]);
  };
  const install = (input, count) =>
    spawnSync('python3', ['-I', installer, 'install', repo, String(count)], {
      input,
      encoding: 'utf8',
    });
  const sync = (files) => install(pack(files), files.length);
  const mode = (file) => fs.statSync(path.join(repo, file)).mode & 0o777;
  const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
  return { repo, outside, git, pack, install, sync, mode, read };
}

test('installs a batch with private, executable and existing modes kept', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'kept.md'), 'a longer previous body');
  fs.chmodSync(path.join(f.repo, 'kept.md'), 0o640);
  fs.writeFileSync(path.join(f.repo, 'was-public.env'), 'old');
  // A private fixture replaces the file: another name for the old one never sees the secret.
  fs.linkSync(path.join(f.repo, 'was-public.env'), path.join(f.repo, 'old-link.env'));
  const result = f.sync([
    { dst: 'plain.md' },
    { dst: 'deep/er/run.sh' },
    { dst: "it's a file.md", content: 'spaces\n' },
    { dst: 'kept.md', content: 'new' },
    { dst: 'was-public.env', content: 'secret', mode: 0o600 },
    { dst: 'private.sh', mode: 0o600 },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "  [OK] plain.md\n  [OK] deep/er/run.sh\n  [OK] it's a file.md\n  [OK] kept.md\n  [OK] was-public.env\n  [OK] private.sh\n",
  );
  assert.deepEqual(
    ['plain.md', 'deep/er/run.sh', 'kept.md', 'was-public.env', 'private.sh'].map(f.mode),
    [0o644, 0o755, 0o640, 0o600, 0o700],
  );
  assert.deepEqual([f.read('kept.md'), f.read('was-public.env')], ['new', 'secret']);
  assert.equal(f.read('old-link.env'), 'old');
});

test('refuses every way out of the checkout before it writes anything', (t) => {
  const f = fixture(t);
  fs.symlinkSync(f.outside, path.join(f.repo, 'linked-dir'));
  fs.symlinkSync(path.join(f.outside, 'target'), path.join(f.repo, 'linked-file'));
  fs.symlinkSync(path.join(f.outside, 'gone/dir'), path.join(f.repo, 'dangling'));
  for (const [dst, reason] of [
    ['linked-dir/a.md', /parent escapes checkout/],
    ['linked-dir/new/a.md', /parent escapes checkout/],
    ['dangling/a.md', /parent escapes checkout/],
    ['linked-file', /symlink escapes checkout/],
    ['new/../../outside/a.md', /destination escapes checkout/],
  ])
    for (const mode of [0o644, 0o600]) {
      const result = f.sync([{ dst: 'first.md' }, { dst, mode }]);
      assert.notEqual(result.status, 0, dst);
      assert.match(result.stderr, reason);
      assert.equal(result.stdout, '');
      assert.equal(fs.existsSync(path.join(f.repo, 'first.md')), false);
      assert.deepEqual(fs.readdirSync(f.outside), []);
    }
});

test('a link that stays inside the checkout is still followed', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.repo, 'real'));
  fs.symlinkSync('real', path.join(f.repo, 'alias'));
  assert.equal(f.sync([{ dst: 'alias/a.md' }]).status, 0);
  assert.equal(f.read('real/a.md'), 'alias/a.md');
});

test('an incomplete stream installs nothing', (t) => {
  const f = fixture(t);
  const files = [{ dst: 'a.md' }, { dst: 'b.md' }];
  const stream = f.pack(files);
  // Cut between entries (a complete-looking archive), inside one, and before the first.
  for (const end of [1024, 1100, 0]) {
    const result = f.install(stream.subarray(0, end), files.length);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(f.repo, 'a.md')), false, `cut at ${end}`);
  }
  assert.match(f.install(stream.subarray(0, 1024), 2).stderr, /holds 1 of 2 files/);
});

test('only tracked destinations are hidden from git status, and they are reported', (t) => {
  const f = fixture(t);
  for (const name of ['CLAUDE.md', 'glob-x.md']) fs.writeFileSync(path.join(f.repo, name), 'up');
  f.git('add', '.');
  f.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'upstream');
  const result = f.sync([{ dst: './CLAUDE.md' }, { dst: 'glob-*.md' }, { dst: 'new.md' }]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /\[WARN\] forced fixture patch .*'\.\/CLAUDE\.md'/);
  assert.doesNotMatch(result.stderr, /new\.md|glob/);
  assert.equal(f.git('ls-files', '-v'), 'S CLAUDE.md\nH glob-x.md\n');
});

test('a checkout git cannot read or mark fails instead of passing as untracked', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'CLAUDE.md'), 'up');
  f.git('add', '.');
  fs.writeFileSync(path.join(f.repo, '.git/index.lock'), '');
  const locked = f.sync([{ dst: 'CLAUDE.md' }]);
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /Could not set skip-worktree on CLAUDE\.md/);
  assert.doesNotMatch(locked.stdout, /\[OK\]/);
  fs.rmSync(path.join(f.repo, '.git/index.lock'));
  fs.writeFileSync(path.join(f.repo, '.git/index'), 'corrupt');
  assert.match(f.sync([{ dst: 'CLAUDE.md' }]).stderr, /Could not list tracked fixtures/);
  fs.rmSync(path.join(f.repo, '.git'), { recursive: true });
  assert.equal(f.sync([{ dst: 'CLAUDE.md' }]).status, 0, 'a checkout outside git tracks nothing');
});

/** Installs from part files below the checkout, as a push over a node link does. */
function pushFixture(t) {
  const f = fixture(t);
  const staging = path.join(f.repo, '.agent/fixture-sync');
  const kit = path.join(path.dirname(f.repo), 'kit');
  fs.mkdirSync(kit);
  const stage = (lines, name = 'current') => {
    const manifest = path.join(path.dirname(f.repo), 'push-manifest');
    fs.writeFileSync(manifest, lines.map((fields) => `${fields.join('\t')}\n`).join(''));
    const archive = gzipSync(execFileSync('python3', ['-I', installer, 'pack', manifest]));
    const parts = path.join(staging, name);
    fs.mkdirSync(parts, { recursive: true });
    for (let at = 0; at * 100 < archive.length; at += 1)
      fs.writeFileSync(
        path.join(parts, String(at).padStart(6, '0')),
        archive.subarray(at * 100, at * 100 + 100),
      );
    return () =>
      spawnSync(
        'python3',
        ['-I', installer, 'install', f.repo, String(lines.length), 'demo', parts],
        { encoding: 'utf8' },
      );
  };
  return { ...f, staging, kit, stage, push: (lines, name) => stage(lines, name)() };
}

test('installs a pushed directory with its modes and links, then removes the parts', (t) => {
  const f = pushFixture(t);
  fs.writeFileSync(path.join(f.kit, 'run.sh'), 'echo');
  fs.chmodSync(path.join(f.kit, 'run.sh'), 0o755);
  fs.symlinkSync('run.sh', path.join(f.kit, 'link'));
  // What stands at a destination is replaced; a link there is not written through.
  fs.writeFileSync(path.join(f.outside, 'victim'), 'untouched');
  fs.mkdirSync(path.join(f.repo, 'kit'));
  fs.symlinkSync(path.join(f.outside, 'victim'), path.join(f.repo, 'kit/run.sh'));
  for (const name of ['abandoned', 'newer'])
    fs.mkdirSync(path.join(f.staging, name), { recursive: true });

  // The directory's own mode is set even where one already stands.
  fs.chmodSync(f.kit, 0o700);
  const result = f.push([
    ['kit', f.kit, 'directory'],
    ['kit/run.sh', path.join(f.kit, 'run.sh'), 'directory'],
    ['kit/link', path.join(f.kit, 'link'), 'directory'],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read('kit/run.sh'), 'echo');
  assert.equal(f.mode('kit/run.sh'), 0o755);
  assert.equal(f.mode('kit'), 0o700);
  assert.equal(fs.readlinkSync(path.join(f.repo, 'kit/link')), 'run.sh');
  assert.equal(fs.readFileSync(path.join(f.outside, 'victim'), 'utf8'), 'untouched');
  assert.deepEqual(fs.readdirSync(f.staging), ['newer'], 'a newer sync still needs its parts');
});

test('refuses a pushed file below a link the same push installs, and still removes the parts', (t) => {
  const f = pushFixture(t);
  fs.symlinkSync(f.outside, path.join(f.kit, 'out'));
  fs.writeFileSync(path.join(f.kit, 'file'), 'x');
  const result = f.push([
    ['kit', f.kit, 'directory'],
    ['kit/out', path.join(f.kit, 'out'), 'directory'],
    ['kit/out/escaped', path.join(f.kit, 'file'), 'directory'],
  ]);
  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readdirSync(f.outside), []);
  assert.equal(fs.existsSync(f.staging), false);
});

test('an installer that starts after a newer sync installs nothing', (t) => {
  const f = pushFixture(t);
  const source = (content) => {
    const file = path.join(f.kit, content);
    fs.writeFileSync(file, content);
    return [['a.md', file]];
  };
  const older = f.stage(source('older'), '1');
  const newer = f.stage(source('newer'), '2');
  assert.equal(newer().status, 0);
  const late = older();
  assert.notEqual(late.status, 0);
  assert.match(late.stderr, /newer fixture sync replaced this one/);
  assert.equal(f.read('a.md'), 'newer');

  // A sync with nothing to install shuts older ones out as well.
  const pending = f.stage(source('pending'), '3');
  const empty = f.push([], '4');
  assert.equal(empty.status, 0, empty.stderr);
  assert.notEqual(pending().status, 0);
  assert.equal(f.read('a.md'), 'newer');
});

test('a read-only directory arrives read-only and can be installed again', (t) => {
  const f = pushFixture(t);
  const file = path.join(f.kit, 'file');
  fs.writeFileSync(file, 'x');
  for (const run of ['1', '2']) {
    const result = f.push(
      [
        ['kit', f.kit, 'directory', '555'],
        ['kit/file', file, 'directory'],
      ],
      run,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.mode('kit'), 0o555);
  }
  fs.chmodSync(path.join(f.repo, 'kit'), 0o755);
});

test('waits for an earlier installer that may still be writing', async (t) => {
  const f = fixture(t);
  const lock =
    'import fcntl,os,sys; fcntl.flock(os.open(sys.argv[1], 0), fcntl.LOCK_EX); print("held", flush=True); sys.stdin.read()';
  const holder = spawn('python3', ['-I', '-c', lock, f.repo], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => holder.kill('SIGKILL'));
  await once(holder.stdout, 'data');
  const later = spawn('python3', ['-I', installer, 'install', f.repo, '1'], {
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  t.after(() => later.kill('SIGKILL'));
  const exited = once(later, 'exit');
  later.stdin.end(f.pack([{ dst: 'new.md' }]));
  assert.equal(await Promise.race([exited, delay(400, 'waiting')]), 'waiting');
  assert.equal(fs.existsSync(path.join(f.repo, 'new.md')), false);
  holder.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(f.read('new.md'), 'new.md');
});
