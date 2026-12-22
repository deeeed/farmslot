import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';

// A gateway started from an IDE can carry these; the gateway copies its environment on import.
const inherited = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-inherited-'));
const inheritedRan = path.join(inherited, 'ran');
const inheritedCommand = path.join(inherited, 'command');
writeFileSync(inheritedCommand, `#!/bin/sh\necho "$0 $*" >> '${inheritedRan}'\nexit 1\n`, {
  mode: 0o755,
});
const overrides = {
  GIT_SSH_COMMAND: inheritedCommand,
  GIT_ASKPASS: inheritedCommand,
  SSH_ASKPASS: inheritedCommand,
};
const original = { ...process.env };
Object.assign(process.env, overrides);
const { removeProtectedSkillsSnapshot, resolveSkillsSourceOverride } =
  await import('./skills-source-override.js');
for (const name of Object.keys(overrides)) {
  if (original[name] === undefined) delete process.env[name];
  else process.env[name] = original[name];
}
after(() => rmSync(inherited, { recursive: true }));

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env,
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const missing = (repo: string, sha: string) =>
  git(repo, 'rev-list', '--objects', '--missing=print', '--no-walk', sha)
    .split('\n')
    .filter((line) => line.startsWith('?')).length;

/** A `blob:none` clone at `main` that holds the `next` commit and trees without their blobs. */
function partialClone(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-partial-')));
  t.after(() => removeProtectedSkillsSnapshot(root));
  const upstream = path.join(root, 'upstream');
  mkdirSync(path.join(upstream, 'skills'), { recursive: true });
  git(upstream, 'init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.email', 'test@farmslot.local'],
    ['user.name', 'Farmslot Test'],
    ['commit.gpgsign', 'false'],
    ['maintenance.auto', 'false'],
    ['uploadpack.allowFilter', 'true'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
  ])
    git(upstream, 'config', key!, value!);
  const commit = (text: string) => {
    writeFileSync(path.join(upstream, 'skills/one.md'), `one ${text}\n`);
    writeFileSync(path.join(upstream, 'CHANGELOG.md'), `changes ${text}\n`);
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', text);
  };
  commit('base');
  git(upstream, 'checkout', '-q', '-b', 'next');
  commit('next');
  const sha = git(upstream, 'rev-parse', 'HEAD');
  git(upstream, 'checkout', '-q', 'main');
  const base = path.join(root, 'metamask-skills');
  git(root, 'clone', '-q', '--filter=blob:none', `file://${upstream}`, base);
  assert.equal(missing(base, sha), 2, 'the fixture lacks the blobs of the requested commit');
  const cacheRoot = path.join(root, 'cache');
  return {
    root,
    upstream,
    base,
    sha,
    resolve: () => resolveSkillsSourceOverride({ ref: sha }, { baseSkillsDir: base, cacheRoot }),
    cached: () => {
      const directory = path.join(cacheRoot, 'skills-overrides');
      return existsSync(directory) ? readdirSync(directory) : [];
    },
  };
}

test('a ref snapshot of a partial clone fetches the missing blobs and leaves the clone as it was', async (t) => {
  const f = partialClone(t);
  const state = () => [
    git(f.base, 'rev-parse', 'HEAD'),
    git(f.base, 'symbolic-ref', 'HEAD'),
    git(f.base, 'for-each-ref'),
    git(f.base, 'status', '--porcelain'),
    readFileSync(path.join(f.base, '.git/config'), 'utf8'),
    existsSync(path.join(f.base, '.git/FETCH_HEAD')),
  ];
  // A filter the clone's own configuration names must not run while the tree is read.
  const ran = path.join(f.root, 'ran');
  git(f.base, 'config', 'filter.evil.smudge', `touch ${ran}; cat`);
  mkdirSync(path.join(f.base, '.git/info'), { recursive: true });
  writeFileSync(path.join(f.base, '.git/info/attributes'), '* filter=evil\n');
  const before = state();

  const resolved = await f.resolve();
  assert.equal(
    readFileSync(path.join(resolved.resolvedPath, 'skills/one.md'), 'utf8'),
    'one next\n',
  );
  assert.equal(
    readFileSync(path.join(resolved.resolvedPath, 'CHANGELOG.md'), 'utf8'),
    'changes next\n',
  );
  assert.equal(resolved.dirty, false);
  assert.equal(missing(f.base, f.sha), 0);
  assert.deepEqual(state(), before);
  assert.equal(existsSync(ran), false);
  assert.equal((await f.resolve()).digest, resolved.digest, 'the sealed snapshot verifies');
});

test('a ref snapshot is refused before cloning when its missing blobs cannot be fetched', async (t) => {
  const f = partialClone(t);
  renameSync(f.upstream, `${f.upstream}-gone`);
  await assert.rejects(f.resolve(), (error: Error) => {
    assert.match(error.message, new RegExp(`${f.sha} is missing 2 Git object\\(s\\)`));
    assert.match(error.message, /access to its remote, or use a full clone, then retry/);
    assert.ok(error.cause instanceof Error);
    return true;
  });
  assert.deepEqual(f.cached(), [], 'nothing was cloned or sealed');
  // The refusal is no cache entry: the same request works once the remote is back.
  renameSync(`${f.upstream}-gone`, f.upstream);
  assert.equal((await f.resolve()).dirty, false);
});

test('hydration runs no transport command the clone configures for itself', async (t) => {
  const f = partialClone(t);
  const ran = path.join(f.root, 'ran');
  git(f.base, 'config', 'remote.origin.uploadpack', `touch ${ran}; git-upload-pack`);
  await assert.rejects(f.resolve(), (error: Error) => {
    assert.match(error.message, /sets remote\.<name>\.uploadpack.* Remove that setting/);
    return true;
  });
  git(f.base, 'config', '--unset', 'remote.origin.uploadpack');
  git(f.base, 'config', 'protocol.ext.allow', 'always');
  git(f.base, 'config', 'remote.origin.url', `ext::touch ${ran}`);
  await assert.rejects(f.resolve(), /transport 'ext' not allowed/);
  assert.equal(existsSync(ran), false);
});

test('hydration uses no SSH or askpass command the gateway inherited', async (t) => {
  const f = partialClone(t);
  // Nothing listens on port 1, so the plain ssh client fails at once.
  git(f.base, 'config', 'remote.origin.url', 'ssh://git@127.0.0.1:1/skills.git');
  await assert.rejects(f.resolve(), /could not be fetched .*Connection refused/su);
  assert.equal(existsSync(inheritedRan), false);

  // A remote that asks for a password, which is when Git runs an askpass command.
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(f.root, name));
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
      ...['-subj', '/CN=localhost', '-keyout', key!, '-out', cert!],
    ],
    { stdio: 'ignore', timeout: 15_000 },
  );
  let requests = 0;
  const server = createServer(
    { key: readFileSync(key!), cert: readFileSync(cert!) },
    (_, response) => {
      requests += 1;
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="skills"' }).end();
    },
  ).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  git(f.base, 'config', 'http.sslVerify', 'false');
  git(f.base, 'config', 'remote.origin.url', `https://127.0.0.1:${port}/skills.git`);
  await assert.rejects(f.resolve(), /could not be fetched/);
  assert.ok(requests > 0, 'Git reached the server and was asked to log in');
  assert.equal(existsSync(inheritedRan), false);
});

test('blobs an archive would leave out are fetched too', async (t) => {
  const f = partialClone(t);
  mkdirSync(path.join(f.base, '.git/info'), { recursive: true });
  writeFileSync(path.join(f.base, '.git/info/attributes'), 'CHANGELOG.md export-ignore\n');
  assert.equal((await f.resolve()).dirty, false);
  assert.equal(missing(f.base, f.sha), 0);
});
