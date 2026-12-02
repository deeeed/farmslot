import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, mock, test } from 'node:test';

import {
  GITHUB_ACCOUNTS_BY_OWNER_ENV,
  GITHUB_ACCOUNTS_ROUTING_FILENAME,
  GitHubAccountRoutingError,
} from '@farmslot/protocol/node/github-account-routing';

import { type GitHubFixtureHandler, startGitHubFixture } from './github-test-fixtures.js';

const authCalls: Array<{ host: string; login: string | undefined }> = [];
const tokensByLogin = new Map<string, string>([
  ['default', 'tok-default'],
  ['abretonc7s', 'tok-work'],
  ['deeeed', 'tok-personal'],
]);

const realGithubCli = await import('../host-services/github-cli.js');
mock.module('../host-services/github-cli.js', {
  namedExports: {
    ...realGithubCli,
    githubCli: {
      ...realGithubCli.githubCli,
      authToken: async (host: string, login?: string) => {
        authCalls.push({ host, login });
        const token = tokensByLogin.get(login ?? 'default');
        if (!token) throw new Error(`missing fixture token for ${login ?? 'default'}`);
        return token;
      },
    },
  },
});

const { github } = await import('./github-client.js');
const { githubAmbientGraphQL } = await import('./github-graphql.js');
const { resetGitHubConditionalCacheForTests } = await import('./github-operations.js');
const { resetGitHubTokensForTests } = await import('./github-transport.js');

let route: GitHubFixtureHandler = () => ({ body: {} });
let fixture: Awaited<ReturnType<typeof startGitHubFixture>>;
let homeDir: string;
const prevHome = process.env.FARMSLOT_HOME;
const prevEnvMap = process.env[GITHUB_ACCOUNTS_BY_OWNER_ENV];
const prevApiUrl = process.env.FARMSLOT_GITHUB_API_URL;
const realFetch = globalThis.fetch;

before(async () => {
  fixture = await startGitHubFixture((req) => route(req));
  homeDir = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-gh-route-'));
  process.env.FARMSLOT_HOME = homeDir;
  delete process.env[GITHUB_ACCOUNTS_BY_OWNER_ENV];
  delete process.env.FARMSLOT_GITHUB_API_URL;
  // Route real fetch traffic to the local fixture server while keeping keyring resolution live.
  globalThis.fetch = ((url: string | URL, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(String(url));
    return realFetch(fixture.origin + parsed.pathname + parsed.search, init);
  }) as typeof globalThis.fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
  else process.env.FARMSLOT_HOME = prevHome;
  if (prevEnvMap === undefined) delete process.env[GITHUB_ACCOUNTS_BY_OWNER_ENV];
  else process.env[GITHUB_ACCOUNTS_BY_OWNER_ENV] = prevEnvMap;
  if (prevApiUrl === undefined) delete process.env.FARMSLOT_GITHUB_API_URL;
  else process.env.FARMSLOT_GITHUB_API_URL = prevApiUrl;
  resetGitHubTokensForTests();
  resetGitHubConditionalCacheForTests();
  rmSync(homeDir, { recursive: true, force: true });
  await fixture.close();
});

test('routes PR publish, list, view, REST and GraphQL calls per owner without switching gh global default', async () => {
  authCalls.length = 0;
  resetGitHubTokensForTests();
  resetGitHubConditionalCacheForTests();

  const routingFile = path.join(homeDir, GITHUB_ACCOUNTS_ROUTING_FILENAME);
  writeFileSync(
    routingFile,
    JSON.stringify({
      MetaMask: 'abretonc7s',
      'consensys-vertical-apps': 'abretonc7s',
      deeeed: 'deeeed',
    }),
  );

  const seenAuth: Array<{ url: string; auth: string }> = [];
  route = (req) => {
    seenAuth.push({ url: req.url, auth: String(req.headers.authorization ?? '') });
    if (req.url.endsWith('/graphql')) {
      const body = JSON.parse(req.body) as { query?: string; variables?: Record<string, unknown> };
      if (body.query?.includes('pullRequests(')) {
        return {
          body: {
            data: {
              repository: {
                pullRequests: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
              },
              rateLimit: { cost: 1 },
            },
          },
        };
      }
      if (body.query?.includes('pullRequest(')) {
        return {
          body: {
            data: {
              repository: { pullRequest: { id: 'PR_1', number: 405, title: 'Fix' } },
              rateLimit: { cost: 1 },
            },
          },
        };
      }
      return { body: { data: { repository: { ok: true }, rateLimit: { cost: 1 } } } };
    }
    if (req.method === 'POST' && req.url.endsWith('/pulls')) {
      return {
        body: { html_url: 'https://github.com/consensys-vertical-apps/va-mmcx-terminal/pull/405' },
      };
    }
    return { body: { ok: true } };
  };

  // Work org PR create, view, list, REST and ambient GraphQL -> abretonc7s
  await github.prCreate(
    'consensys-vertical-apps/va-mmcx-terminal',
    { head: 'feat/test', base: 'main', title: 'Test', body: 'Body', draft: true },
    { force: true },
  );
  await github.prView('metamask/metamask-mobile', 405, ['title'], { force: true });
  await github.prList(
    'Consensys-Vertical-Apps/va-mmcx-terminal',
    { state: 'open' },
    { force: true },
  );
  await github.rest('GET', 'repos/MetaMask/metamask-mobile/pulls/405', { force: true });
  await githubAmbientGraphQL(
    'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }',
    { owner: 'consensys-vertical-apps', name: 'va-mmcx-terminal' },
    'pr.list:prefetch',
  );

  // Personal org -> deeeed
  await github.prList('deeeed/farmslot', { state: 'open' }, { force: true });

  // Unmapped org -> ambient default (login undefined)
  await github.rest('GET', 'repos/unmapped-org/some-repo/pulls', { force: true });

  // Explicit account override ALWAYS wins over local mapping
  await github.rest('GET', 'repos/MetaMask/metamask-mobile/pulls', {
    force: true,
    account: { host: 'github.com', token: 'tok-explicit', scope: 'explicit-test' },
  });

  assert.deepEqual(
    seenAuth.map((entry) => entry.auth),
    [
      'token tok-work',
      'token tok-work',
      'token tok-work',
      'token tok-work',
      'token tok-work',
      'token tok-personal',
      'token tok-default',
      'token tok-explicit',
    ],
  );
  assert.deepEqual(authCalls, [
    { host: 'github.com', login: 'abretonc7s' },
    { host: 'github.com', login: 'deeeed' },
    { host: 'github.com', login: undefined },
  ]);

  rmSync(routingFile);
});

test('invalid github-accounts.json surfaces a clean error without leaking secrets', async () => {
  resetGitHubTokensForTests();
  const routingFile = path.join(homeDir, GITHUB_ACCOUNTS_ROUTING_FILENAME);
  const secret = 'ghp_ShouldNeverAppearInAnyErrorMessage9999';
  writeFileSync(routingFile, `{"MetaMask": "${secret}"`);
  try {
    await assert.rejects(
      async () => {
        await github.prList('MetaMask/metamask-mobile', { state: 'open' }, { force: true });
      },
      (error: unknown) => {
        assert.ok(error instanceof GitHubAccountRoutingError);
        assert.ok(!error.message.includes(secret), 'must never leak token');
        return true;
      },
    );
  } finally {
    rmSync(routingFile, { force: true });
  }
});
