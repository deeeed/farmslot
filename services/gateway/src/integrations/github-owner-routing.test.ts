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
const { ghCliEnvForAccount, resolveReviewGatePublicationAccount } =
  await import('../pr-monitoring/github-account.js');
const { prReviewComments } = await import('../methods/pr/review-comments.js');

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

test('paginated operation pins its routed login once at start even if github-accounts.json changes mid-flight', async () => {
  authCalls.length = 0;
  resetGitHubTokensForTests();
  resetGitHubConditionalCacheForTests();
  const routingFile = path.join(homeDir, GITHUB_ACCOUNTS_ROUTING_FILENAME);
  writeFileSync(routingFile, JSON.stringify({ MetaMask: 'abretonc7s' }));

  const pageAuths: string[] = [];
  route = (req) => {
    pageAuths.push(String(req.headers.authorization ?? ''));
    if (req.url.includes('page=2')) {
      return { body: [{ id: 2 }] };
    }
    // Mutate github-accounts.json mid-pagination: page 2 MUST stay pinned to page 1's account.
    writeFileSync(routingFile, JSON.stringify({ MetaMask: 'deeeed' }));
    return {
      headers: {
        link: `<https://api.github.com/repos/MetaMask/metamask-mobile/issues?per_page=100&page=2>; rel="next"`,
      },
      body: [{ id: 1 }],
    };
  };

  try {
    const pages = await github.rest<Array<{ id: number }>>(
      'GET',
      'repos/MetaMask/metamask-mobile/issues',
      { paginate: true, force: true },
    );
    assert.deepEqual(pages, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(
      pageAuths,
      ['token tok-work', 'token tok-work'],
      'all pages of one operation stay pinned to the login resolved at operation start',
    );

    // A subsequent new operation picks up the updated mapping.
    pageAuths.length = 0;
    route = (req) => {
      pageAuths.push(String(req.headers.authorization ?? ''));
      return { body: [{ id: 3 }] };
    };
    await github.rest('GET', 'repos/MetaMask/metamask-mobile/issues', { force: true });
    assert.deepEqual(pageAuths, ['token tok-personal']);
  } finally {
    rmSync(routingFile, { force: true });
  }
});

test('review-gate publication account fails closed for mapped repos and falls back only for unmapped repos', async () => {
  resetGitHubTokensForTests();
  resetGitHubConditionalCacheForTests();
  const routingFile = path.join(homeDir, GITHUB_ACCOUNTS_ROUTING_FILENAME);
  writeFileSync(routingFile, JSON.stringify({ 'consensys-vertical-apps': 'abretonc7s' }));

  try {
    // 1. Mapped repo whose /user verification fails -> MUST reject (fail closed).
    route = () => ({ status: 401, body: { message: 'Bad credentials' } });
    await assert.rejects(
      resolveReviewGatePublicationAccount('owner-1', 'consensys-vertical-apps/va-mmcx-terminal'),
      /Bad credentials|401|GitHub/,
    );

    // 2. Mapped repo whose /user returns the wrong login -> MUST reject (fail closed).
    route = () => ({ body: { login: 'deeeed' } });
    await assert.rejects(
      resolveReviewGatePublicationAccount('owner-1', 'consensys-vertical-apps/va-mmcx-terminal'),
      /does not match the selected account/,
    );

    // 3. Mapped repo whose /user matches -> returns verified account binding.
    route = () => ({ body: { login: 'abretonc7s' } });
    const verified = await resolveReviewGatePublicationAccount(
      'owner-1',
      'consensys-vertical-apps/va-mmcx-terminal',
    );
    assert.equal(verified?.account.login, 'abretonc7s');

    // 4. Unmapped repo whose /user fails -> falls back to undefined (optional Viewed).
    route = () => ({ status: 401, body: { message: 'Bad credentials' } });
    const unmapped = await resolveReviewGatePublicationAccount('owner-1', 'other-org/repo');
    assert.equal(unmapped, undefined);

    // 5. Corrupt github-accounts.json -> MUST reject with GitHubAccountRoutingError (fail closed).
    writeFileSync(routingFile, '{"consensys-vertical-apps":');
    await assert.rejects(
      resolveReviewGatePublicationAccount('owner-1', 'consensys-vertical-apps/va-mmcx-terminal'),
      GitHubAccountRoutingError,
    );
  } finally {
    rmSync(routingFile, { force: true });
  }
});

test('prReviewComments returns viewer.login from the routed GraphQL account rather than ambient /user', async () => {
  resetGitHubTokensForTests();
  resetGitHubConditionalCacheForTests();
  const routingFile = path.join(homeDir, GITHUB_ACCOUNTS_ROUTING_FILENAME);
  writeFileSync(
    routingFile,
    JSON.stringify({
      'consensys-vertical-apps': 'abretonc7s',
      deeeed: 'deeeed',
    }),
  );

  let restUserCalled = false;
  route = (req) => {
    if (req.url.endsWith('/user')) {
      restUserCalled = true;
      return { body: { login: 'wrong-ambient-user' } };
    }
    if (req.url.endsWith('/graphql')) {
      const auth = String(req.headers.authorization ?? '');
      const login = auth === 'token tok-work' ? 'abretonc7s' : 'deeeed';
      const body = JSON.parse(req.body) as { query?: string };
      assert.match(body.query ?? '', /\bviewer\s*\{\s*login\s*\}/);
      return {
        body: {
          data: {
            viewer: { login },
            repository: { pullRequest: { reviewThreads: { nodes: [] } } },
            rateLimit: { cost: 1 },
          },
        },
      };
    }
    return { body: {} };
  };

  try {
    const work = await prReviewComments({
      pr: 405,
      repo: 'consensys-vertical-apps/va-mmcx-terminal',
    });
    const personal = await prReviewComments({ pr: 2660, repo: 'deeeed/farmslot' });
    assert.equal(work.currentUser, 'abretonc7s');
    assert.equal(personal.currentUser, 'deeeed');
    assert.equal(restUserCalled, false, 'routed viewer.login avoids ambient GET /user');
  } finally {
    rmSync(routingFile, { force: true });
  }
});

test('ghCliEnvForAccount sets GITHUB_TOKEN on github.com and *.ghe.com and GH_ENTERPRISE_TOKEN on GHES while scrubbing stale tokens', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GH_TOKEN: 'stale-gh',
    GITHUB_TOKEN: 'stale-github',
    GH_ENTERPRISE_TOKEN: 'stale-ghe',
    GITHUB_ENTERPRISE_TOKEN: 'stale-github-ent',
  };

  const dotCom = ghCliEnvForAccount(baseEnv, { host: 'github.com', token: 'tok-com' });
  assert.equal(dotCom.GH_HOST, 'github.com');
  assert.equal(dotCom.GITHUB_TOKEN, 'tok-com');
  assert.equal(dotCom.GH_TOKEN, undefined);
  assert.equal(dotCom.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(dotCom.GITHUB_ENTERPRISE_TOKEN, undefined);

  const gheCloud = ghCliEnvForAccount(baseEnv, {
    host: 'consensys.ghe.com',
    token: 'tok-ghe-cloud',
  });
  assert.equal(gheCloud.GH_HOST, 'consensys.ghe.com');
  assert.equal(gheCloud.GITHUB_TOKEN, 'tok-ghe-cloud');
  assert.equal(gheCloud.GH_TOKEN, undefined);
  assert.equal(gheCloud.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(gheCloud.GITHUB_ENTERPRISE_TOKEN, undefined);

  const ghes = ghCliEnvForAccount(baseEnv, {
    host: 'github.enterprise.internal',
    token: 'tok-ent',
  });
  assert.equal(ghes.GH_HOST, 'github.enterprise.internal');
  assert.equal(ghes.GH_ENTERPRISE_TOKEN, 'tok-ent');
  assert.equal(ghes.GITHUB_TOKEN, undefined);
  assert.equal(ghes.GH_TOKEN, undefined);
  assert.equal(ghes.GITHUB_ENTERPRISE_TOKEN, undefined);
});
