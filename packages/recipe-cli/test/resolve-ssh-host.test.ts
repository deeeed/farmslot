import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';

import { resolveSshHost } from '../src/harness/context.js';
import { ProjectBindingError } from '../src/harness/context-state.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-ssh-host-'));
  tempDirs.push(dir);
  return dir;
}

function sandboxSshFailure(): Error {
  return Object.assign(new Error('Command failed: ssh -G -- github.com'), {
    status: 255,
    stderr: 'No user exists for uid 501\n',
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSshHost uses ssh -G output when available', () => {
  const resolved = resolveSshHost('github.com-work', {
    execSsh: (host) => {
      assert.equal(host, 'github.com-work');
      return 'user git\nhostname GitHub.COM\nport 22\n';
    },
  });
  assert.equal(resolved, 'github.com');

  assert.throws(
    () =>
      resolveSshHost('github.com', {
        execSsh: () => 'user git\nport 22\n',
      }),
    (error: unknown) =>
      error instanceof ProjectBindingError && error.code === 'PROJECT_ORIGIN_INVALID',
  );
});

test('resolveSshHost falls back to ~/.ssh/config aliases when ssh -G fails', () => {
  const dir = makeTempDir();
  const configPath = path.join(dir, 'config');
  fs.writeFileSync(
    configPath,
    [
      '# Personal GitHub alias',
      'Host github.com-deeeed',
      '  HostName GitHub.com',
      '  User git',
      '',
      '# First-match wins: second stanza must not override',
      'Host github.com-deeeed',
      '  HostName ignored.example.com',
      '',
      '# Negated pattern excludes internal host from wildcard',
      'Host *.corp.example !excluded.corp.example',
      '  HostName=git.corp.example',
      '',
      '# Match block resets Host matching',
      'Match host foo',
      '  HostName should-not-match.example.com',
      '',
      'Host git-?.example.org',
      '  HostName "git.example.org"',
    ].join('\n'),
  );

  const failingExec = () => {
    throw sandboxSshFailure();
  };

  assert.equal(
    resolveSshHost('github.com-deeeed', { execSsh: failingExec, sshConfigPath: configPath }),
    'github.com',
  );
  assert.equal(
    resolveSshHost('team.corp.example', { execSsh: failingExec, sshConfigPath: configPath }),
    'git.corp.example',
  );
  assert.equal(
    resolveSshHost('excluded.corp.example', { execSsh: failingExec, sshConfigPath: configPath }),
    'excluded.corp.example',
  );
  assert.equal(
    resolveSshHost('git-1.example.org', { execSsh: failingExec, sshConfigPath: configPath }),
    'git.example.org',
  );
});

test('resolveSshHost returns host directly when ssh -G fails and ~/.ssh/config is missing or unreadable', () => {
  const failingExec = () => {
    throw sandboxSshFailure();
  };

  assert.equal(
    resolveSshHost('GitHub.com', {
      execSsh: failingExec,
      sshConfigPath: path.join(os.tmpdir(), `nonexistent-ssh-config-${process.pid}`),
    }),
    'github.com',
  );

  for (const code of ['ENOENT', 'EACCES', 'EPERM'] as const) {
    assert.equal(
      resolveSshHost('github.com', {
        execSsh: failingExec,
        sshConfigPath: '/root/.ssh/config',
        readSshConfig: () => {
          throw Object.assign(new Error(`cannot read: ${code}`), { code });
        },
      }),
      'github.com',
    );
  }
});

test('resolveSshHost rejects invalid hostnames with PROJECT_ORIGIN_INVALID', () => {
  const failingExec = () => {
    throw sandboxSshFailure();
  };

  for (const invalid of ['', 'bad host', 'bad\nhost', 'bad/host', '-bad.example.com', 'host:22']) {
    assert.throws(
      () =>
        resolveSshHost(invalid, {
          execSsh: failingExec,
          readSshConfig: () => 'Host *\n  HostName github.com\n',
          sshConfigPath: '/tmp/ignored-config',
        }),
      (error: unknown) =>
        error instanceof ProjectBindingError && error.code === 'PROJECT_ORIGIN_INVALID',
      `expected ${JSON.stringify(invalid)} to fail with PROJECT_ORIGIN_INVALID`,
    );
  }
});

test('resolveSshHost propagates non-sandbox ssh errors such as syntax errors and timeouts', () => {
  const syntaxError = Object.assign(new Error('Command failed: ssh -G -- github.com'), {
    status: 255,
    stderr: '/Users/test/.ssh/config: line 3: Bad configuration option: nope\n',
  });
  assert.throws(
    () =>
      resolveSshHost('github.com', {
        execSsh: () => {
          throw syntaxError;
        },
        readSshConfig: () => 'Host github.com\n  HostName github.com\n',
        sshConfigPath: '/tmp/ignored-config',
      }),
    (error: unknown) => error === syntaxError,
  );

  const timeoutError = Object.assign(new Error('spawnSync ssh ETIMEDOUT'), {
    code: 'ETIMEDOUT',
    signal: 'SIGTERM',
    killed: true,
  });
  assert.throws(
    () =>
      resolveSshHost('github.com', {
        execSsh: () => {
          throw timeoutError;
        },
      }),
    (error: unknown) => error === timeoutError,
  );

  // Missing binary / sandbox EPERM still use the fallback cleanly.
  for (const code of ['ENOENT', 'EPERM', 'EACCES'] as const) {
    assert.equal(
      resolveSshHost('github.com', {
        execSsh: () => {
          throw Object.assign(new Error(`spawnSync ssh ${code}`), { code });
        },
        sshConfigPath: path.join(os.tmpdir(), `nonexistent-ssh-config-${process.pid}`),
      }),
      'github.com',
    );
  }
});

test('resolveSshHost fallback supports SSH Include directives with globs and cycle guards', () => {
  const dir = makeTempDir();
  const configDir = path.join(dir, 'config.d');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, '01-personal.conf'),
    ['Host github.com-deeeed', '  HostName github.com', ''].join('\n'),
  );
  fs.writeFileSync(
    path.join(configDir, '02-override.conf'),
    ['Host github.com-deeeed', '  HostName ignored.example.com', ''].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'conditional.conf'), 'HostName conditional.example.com\n');
  fs.writeFileSync(path.join(dir, 'cycle-a.conf'), 'Include cycle-b.conf\n');
  fs.writeFileSync(
    path.join(dir, 'cycle-b.conf'),
    ['Include cycle-a.conf', 'Host cyclic-alias', '  HostName cyclic.example.com', ''].join('\n'),
  );
  const configPath = path.join(dir, 'config');
  fs.writeFileSync(
    configPath,
    [
      'Include config.d/*.conf',
      'Include cycle-a.conf',
      'Host cond-match',
      '  Include conditional.conf',
      'Host cond-other',
      '  Include conditional.conf',
      '',
    ].join('\n'),
  );

  const failingExec = () => {
    throw sandboxSshFailure();
  };

  assert.equal(
    resolveSshHost('github.com-deeeed', { execSsh: failingExec, sshConfigPath: configPath }),
    'github.com',
  );
  assert.equal(
    resolveSshHost('cond-match', { execSsh: failingExec, sshConfigPath: configPath }),
    'conditional.example.com',
  );
  assert.equal(
    resolveSshHost('cond-miss', { execSsh: failingExec, sshConfigPath: configPath }),
    'cond-miss',
  );
  assert.equal(
    resolveSshHost('cyclic-alias', { execSsh: failingExec, sshConfigPath: configPath }),
    'cyclic.example.com',
  );
});
