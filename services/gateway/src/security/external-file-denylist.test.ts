import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkExternalFileDenylist,
  checkExternalFilePathAndRealpath,
  normalizeExternalPath,
} from './external-file-denylist.js';

const HOME = '/Users/alice';

test('blocks sensitive directories, system files, key material, and env secrets', () => {
  const blockedPaths = [
    '~/.ssh/id_rsa',
    '~/.ssh/config',
    '/Users/alice/.SSH/id_ed25519',
    '~/.gnupg/secring.gpg',
    '~/.aws/credentials',
    '~/.aws/config',
    '~/.config/gh/hosts.yml',
    '~/.config/op/config',
    '~/.config/hub',
    '~/.docker/config.json',
    '~/.azure/accessTokens.json',
    '~/.kube/config',
    '~/.netrc',
    '~/.npmrc',
    '~/.pypirc',
    '~/Library/Keychains/login.keychain-db',
    '/Users/alice/library/keychains/System.keychain',
    '/etc/shadow',
    '/private/etc/shadow',
    '/etc/sudoers',
    '/private/etc/sudoers',
    '/etc/sudoers.d/local',
    '/etc/ssh/ssh_host_ed25519_key',
    '/tmp/project/.env',
    '/tmp/project/.env.local',
    '/tmp/project/.env.production',
    '/tmp/project/.ENV',
    '/tmp/cert.pem',
    '/tmp/private.key',
    '/tmp/id_rsa',
    '/tmp/id_rsa.pub',
    '/tmp/id_ed25519',
    '/tmp/id_ed25519.pub',
    '/tmp/gcp-credentials.json',
    '/tmp/prod-secrets.yaml',
    '/tmp/repo/.git/config',
    '/tmp/repo/.npmrc',
    '/tmp/bad\0path.txt',
    'relative/path.txt',
  ];

  for (const candidate of blockedPaths) {
    const result = checkExternalFileDenylist(candidate, { homeDir: HOME });
    assert.equal(result.blocked, true, `expected blocked: ${candidate}`);
    assert.ok(result.reason, `expected reason for blocked path: ${candidate}`);
  }
});

test('allows safe external files including trace.json and .env template files', () => {
  const allowedPaths = [
    '/tmp/runs/2026-12-07/trace.json',
    '/Users/alice/dev/other-project/temp/runs/001/trace.json',
    '/Users/alice/dev/other-project/.env.example',
    '/Users/alice/dev/other-project/.env.sample',
    '/Users/alice/dev/other-project/.env.template',
    '/Users/alice/dev/other-project/README.md',
    '/Users/alice/dev/other-project/assets/screenshot.png',
    '~/dev/logs/build.log',
  ];

  for (const candidate of allowedPaths) {
    const result = checkExternalFileDenylist(candidate, { homeDir: HOME });
    assert.equal(
      result.blocked,
      false,
      `expected allowed: ${candidate} (got reason: ${result.reason})`,
    );
  }
});

test('checks sensitive names on directory segments as well as file names', () => {
  for (const folder of ['credentials', 'secrets', 'archive.key', 'cert.pem']) {
    const result = checkExternalFileDenylist(`/docs/${folder}/readme.md`);
    assert.equal(result.blocked, true, folder);
    assert.ok(result.reason, folder);
  }
});

test('blocks symlinks pointing from an innocent path to a sensitive target via realpath check', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'external-denylist-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sshDir = path.join(root, '.ssh');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(sshDir, { recursive: true }));
  const keyFile = path.join(sshDir, 'id_rsa');
  const envFile = path.join(root, '.env.local');
  const safeFile = path.join(root, 'trace.json');
  await writeFile(keyFile, 'PRIVATE KEY');
  await writeFile(envFile, 'SECRET=1');
  await writeFile(safeFile, '{"ok":true}');

  const linkToSsh = path.join(root, 'innocent-link.txt');
  const linkToEnv = path.join(root, 'readme-link.md');
  const linkToSafe = path.join(root, 'safe-link.json');
  await symlink(keyFile, linkToSsh);
  await symlink(envFile, linkToEnv);
  await symlink(safeFile, linkToSafe);

  // Lexical check alone sees an innocent filename, but canonical check catches the symlink target.
  assert.equal(checkExternalFileDenylist(linkToSsh, { homeDir: root }).blocked, false);
  const sshCheck = checkExternalFilePathAndRealpath(linkToSsh, await realpath(linkToSsh), {
    homeDir: root,
  });
  assert.equal(sshCheck.blocked, true);

  const envCheck = checkExternalFilePathAndRealpath(linkToEnv, await realpath(linkToEnv), {
    homeDir: root,
  });
  assert.equal(envCheck.blocked, true);

  const safeCheck = checkExternalFilePathAndRealpath(linkToSafe, await realpath(linkToSafe), {
    homeDir: root,
  });
  assert.equal(safeCheck.blocked, false);
});

test('normalizeExternalPath expands tilde and rejects invalid inputs', () => {
  assert.equal(normalizeExternalPath('~/dev/trace.json', HOME), '/Users/alice/dev/trace.json');
  assert.equal(normalizeExternalPath('/tmp/a/../b/trace.json', HOME), '/tmp/b/trace.json');
  assert.equal(normalizeExternalPath('~/dev/trace.json'), null);
  assert.equal(normalizeExternalPath('relative/trace.json', HOME), null);
  assert.equal(normalizeExternalPath('/tmp/a\\b', HOME), null);
  assert.equal(normalizeExternalPath('/tmp/a\0b', HOME), null);
});
