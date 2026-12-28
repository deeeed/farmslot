import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  extractGitHubOwnerFromRepo,
  extractGitHubOwnerFromRestPath,
  GITHUB_ACCOUNTS_BY_OWNER_ENV,
  GITHUB_ACCOUNTS_ROUTING_FILENAME,
  GitHubAccountRoutingError,
  githubAccountsRoutingPath,
  readLocalGitHubAccountRouting,
  resolveLocalGitHubAccountForOwner,
  resolveLocalGitHubAccountForWrite,
} from '../../src/node/github-account-routing.js';

function makeTempHome(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-gh-routing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('missing github-accounts.json gracefully no-ops and returns undefined', (t) => {
  const home = makeTempHome(t);
  const env = { FARMSLOT_HOME: home };
  const routing = readLocalGitHubAccountRouting({ env });
  assert.equal(routing.filePath, path.join(home, GITHUB_ACCOUNTS_ROUTING_FILENAME));
  assert.equal(routing.fileExists, false);
  assert.equal(routing.hasEnvOverride, false);
  assert.equal(routing.byOwner.size, 0);
  assert.equal(resolveLocalGitHubAccountForOwner('MetaMask', { env }), undefined);
});

test('resolves org/owner case-insensitively with wildcard fallback and wrapper formats', (t) => {
  const home = makeTempHome(t);
  const env = { FARMSLOT_HOME: home };
  const filePath = githubAccountsRoutingPath(env);
  writeFileSync(
    filePath,
    JSON.stringify({
      MetaMask: 'AbretonC7s',
      'consensys-vertical-apps': 'abretonc7s',
      deeeed: 'deeeed',
      '*': 'deeeed',
    }),
  );

  assert.equal(resolveLocalGitHubAccountForOwner('metamask', { env }), 'abretonc7s');
  assert.equal(resolveLocalGitHubAccountForOwner('METAMASK', { env }), 'abretonc7s');
  assert.equal(resolveLocalGitHubAccountForOwner('Consensys-Vertical-Apps', { env }), 'abretonc7s');
  assert.equal(resolveLocalGitHubAccountForOwner('DEEEED', { env }), 'deeeed');
  assert.equal(resolveLocalGitHubAccountForOwner('some-other-org', { env }), 'deeeed');

  // Wrapped object shape is also accepted.
  writeFileSync(
    filePath,
    JSON.stringify({
      githubAccountsByOwner: {
        MetaMask: 'abretonc7s',
      },
    }),
  );
  assert.equal(resolveLocalGitHubAccountForOwner('metamask', { env }), 'abretonc7s');
  assert.equal(resolveLocalGitHubAccountForOwner('unmapped-org', { env }), undefined);
});

test('FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER overlays file mappings per owner', (t) => {
  const home = makeTempHome(t);
  writeFileSync(
    path.join(home, GITHUB_ACCOUNTS_ROUTING_FILENAME),
    JSON.stringify({ MetaMask: 'work-user', deeeed: 'personal-user' }),
  );
  const env = {
    FARMSLOT_HOME: home,
    [GITHUB_ACCOUNTS_BY_OWNER_ENV]: JSON.stringify({
      metamask: 'override-user',
      'consensys-vertical-apps': 'work-user',
    }),
  };

  const routing = readLocalGitHubAccountRouting({ env });
  assert.equal(routing.fileExists, true);
  assert.equal(routing.hasEnvOverride, true);
  assert.equal(resolveLocalGitHubAccountForOwner('MetaMask', { env }), 'override-user');
  assert.equal(resolveLocalGitHubAccountForOwner('deeeed', { env }), 'personal-user');
  assert.equal(resolveLocalGitHubAccountForOwner('consensys-vertical-apps', { env }), 'work-user');
});

test('invalid JSON or token-shaped values throw clean errors without leaking secrets', (t) => {
  const home = makeTempHome(t);
  const env = { FARMSLOT_HOME: home };
  const filePath = githubAccountsRoutingPath(env);
  const secretToken = 'ghp_SuperSecretTokenValue1234567890abcd';

  writeFileSync(filePath, `{ "MetaMask": "${secretToken}" broken`);
  assert.throws(
    () => readLocalGitHubAccountRouting({ env }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAccountRoutingError);
      assert.match(error.message, /Invalid JSON/);
      assert.ok(!error.message.includes(secretToken), 'error must never leak raw file content');
      return true;
    },
  );

  // Valid JSON but a token pasted where a login belongs must be rejected without echoing the token.
  writeFileSync(filePath, JSON.stringify({ MetaMask: secretToken }));
  assert.throws(
    () => readLocalGitHubAccountRouting({ env }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAccountRoutingError);
      assert.match(error.message, /MetaMask/);
      assert.match(error.message, /never a token/i);
      assert.ok(!error.message.includes(secretToken), 'error must never leak token value');
      return true;
    },
  );

  // Non-object JSON is rejected cleanly.
  writeFileSync(filePath, JSON.stringify(['MetaMask']));
  assert.throws(() => readLocalGitHubAccountRouting({ env }), GitHubAccountRoutingError);

  // Conflicting case-insensitive duplicate owners in one file are rejected.
  writeFileSync(filePath, JSON.stringify({ MetaMask: 'user-a', metamask: 'user-b' }));
  assert.throws(
    () => readLocalGitHubAccountRouting({ env }),
    (error: unknown) =>
      error instanceof GitHubAccountRoutingError && /Conflicting/.test(error.message),
  );

  // Invalid env JSON is rejected without leaking its raw value.
  rmSync(filePath);
  const badEnv = {
    FARMSLOT_HOME: home,
    [GITHUB_ACCOUNTS_BY_OWNER_ENV]: `{"MetaMask":"${secretToken}"`,
  };
  assert.throws(
    () => readLocalGitHubAccountRouting({ env: badEnv }),
    (error: unknown) => {
      assert.ok(error instanceof GitHubAccountRoutingError);
      assert.match(error.message, /FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER/);
      assert.ok(!error.message.includes(secretToken), 'env error must never leak secret');
      return true;
    },
  );
});

test('layout-2 farm home resolves github-accounts.json under config/', (t) => {
  const home = makeTempHome(t);
  mkdirSync(path.join(home, 'config'), { recursive: true });
  writeFileSync(path.join(home, 'config', 'instance.json'), JSON.stringify({ layout: 2 }));
  writeFileSync(
    path.join(home, 'config', GITHUB_ACCOUNTS_ROUTING_FILENAME),
    JSON.stringify({ MetaMask: 'abretonc7s' }),
  );
  const env = { FARMSLOT_HOME: home };
  assert.equal(
    githubAccountsRoutingPath(env),
    path.join(home, 'config', GITHUB_ACCOUNTS_ROUTING_FILENAME),
  );
  assert.equal(resolveLocalGitHubAccountForOwner('MetaMask', { env }), 'abretonc7s');
});

test('extractGitHubOwnerFromRepo and extractGitHubOwnerFromRestPath parse common forms', () => {
  assert.equal(extractGitHubOwnerFromRepo('MetaMask/metamask-mobile'), 'MetaMask');
  assert.equal(
    extractGitHubOwnerFromRepo('github.com/consensys-vertical-apps/va-mmcx-terminal'),
    'consensys-vertical-apps',
  );
  assert.equal(
    extractGitHubOwnerFromRepo('git@github.com:consensys-vertical-apps/va-mmcx-terminal.git'),
    'consensys-vertical-apps',
  );
  assert.equal(extractGitHubOwnerFromRepo('git@github.com-deeeed:deeeed/farmslot.git'), 'deeeed');
  assert.equal(
    extractGitHubOwnerFromRepo('https://github.com/MetaMask/metamask-extension.git'),
    'MetaMask',
  );
  assert.equal(extractGitHubOwnerFromRepo(''), undefined);
  assert.equal(extractGitHubOwnerFromRepo('not-a-repo'), undefined);

  assert.equal(
    extractGitHubOwnerFromRestPath('repos/MetaMask/metamask-mobile/pulls/123'),
    'MetaMask',
  );
  assert.equal(
    extractGitHubOwnerFromRestPath(
      '/repos/consensys-vertical-apps/va-mmcx-terminal/pulls?state=open',
    ),
    'consensys-vertical-apps',
  );
  assert.equal(
    extractGitHubOwnerFromRestPath(
      'https://api.github.com/repos/deeeed/farmslot/issues/1/comments',
    ),
    'deeeed',
  );
  assert.equal(
    extractGitHubOwnerFromRestPath('https://ghe.example.com/api/v3/repos/Org-1/app/commits'),
    'Org-1',
  );
  assert.equal(extractGitHubOwnerFromRestPath('user'), undefined);
});

test('a write needs a mapped owner only when github-accounts.json exists', (t) => {
  const home = makeTempHome(t);
  const env: Record<string, string> = { FARMSLOT_HOME: home };
  assert.equal(resolveLocalGitHubAccountForWrite('deeeed/app', { env }), undefined);
  writeFileSync(
    path.join(home, GITHUB_ACCOUNTS_ROUTING_FILENAME),
    JSON.stringify({ MetaMask: 'work-user' }),
  );
  assert.equal(resolveLocalGitHubAccountForWrite('metamask/app', { env }), 'work-user');
  assert.throws(
    () => resolveLocalGitHubAccountForWrite('deeeed/app', { env }),
    (error: unknown) =>
      error instanceof GitHubAccountRoutingError &&
      /"deeeed" has no mapped account in .*github-accounts\.json/.test(error.message),
  );
  assert.throws(() => resolveLocalGitHubAccountForWrite('not-a-repo', { env }), /cannot be read/);
  // The environment overlay maps owners too.
  const overlaid = { ...env, FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER: '{"deeeed":"me"}' };
  assert.equal(resolveLocalGitHubAccountForWrite('deeeed/app', { env: overlaid }), 'me');
});
