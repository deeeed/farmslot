import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';

import {
  type GitHubFixtureRequest,
  type GitHubFixtureResponse,
  startGitHubFixture,
} from '../../integrations/github-test-fixtures.js';

let route: (request: GitHubFixtureRequest) => GitHubFixtureResponse;
const fixture = await startGitHubFixture((request) => route(request));
process.env.FARMSLOT_GITHUB_API_URL = fixture.origin;

// The real client, middleware and GraphQL classification; only GitHub is the local fixture.
const { github, initGitHubClient } = await import('../../integrations/github-client.js');
const { githubQueryBudget, GitHubQueryBudgetError, withGitHubQueryCaller } =
  await import('../../integrations/github-query-budget.js');
const { getPRRawData, peekRetainedPRRawData, prefetchPRBatchViaGraphQL, shouldPrefetchPRRawData } =
  await import('./raw-cache.js');

after(async () => {
  initGitHubClient(() => undefined, { concurrency: 8 });
  delete process.env.FARMSLOT_GITHUB_API_URL;
  await fixture.close();
});

const openPr = {
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  headRefName: 'feat/a',
  title: 'A',
  statusCheckRollup: { contexts: { nodes: [], pageInfo: { hasNextPage: false } } },
  comments: { nodes: [] },
  commits: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  reviewRequests: { nodes: [] },
};

describe('batch PR prefetch through the classified GraphQL exchange', { concurrency: 1 }, () => {
  beforeEach(() => githubQueryBudget.resetForTests());

  test('partial data with a GraphQL error caches nothing', async () => {
    route = () => ({
      body: {
        data: { repository: { pr_0: { ...openPr, reviewThreads: null } } },
        errors: [
          { path: ['repository', 'pr_0', 'reviewThreads'], message: 'Timeout on reviewThreads' },
        ],
      },
    });
    const seeded = await prefetchPRBatchViaGraphQL(new Map([['org/partial', [1]]]));
    assert.deepEqual([...seeded], []);
    assert.equal(peekRetainedPRRawData('org/partial', 1), undefined);
    assert.equal(shouldPrefetchPRRawData('org/partial', 1), true, 'no snapshot was written');
  });

  test('a chunk that exhausts the quota holds the queued chunk and records its spend', async () => {
    initGitHubClient(() => undefined, { concurrency: 1 });
    const reset = Math.floor(Date.now() / 1000) + 600;
    route = () => ({
      headers: {
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(reset),
      },
      body: {
        data: {
          repository: {
            pr_0: { ...openPr, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
          },
          rateLimit: { cost: 3, remaining: 0, resetAt: new Date(reset * 1000).toISOString() },
        },
      },
    });
    const start = fixture.requests.length;
    try {
      await assert.rejects(
        prefetchPRBatchViaGraphQL(
          new Map([
            ['org/first', [1]],
            ['org/second', [2]],
          ]),
        ),
        GitHubQueryBudgetError,
      );
    } finally {
      initGitHubClient(() => undefined, { concurrency: 8 });
    }
    assert.equal(fixture.requests.length - start, 1, 'the queued chunk never reached GitHub');
    assert.deepEqual(githubQueryBudget.spendSnapshot().callers, [
      { caller: 'pr.list:prefetch', cost: 3, queries: 1 },
    ]);
  });

  test('withGitHubQueryCaller attributes github.graphql spend to the active caller instead of github.graphql', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    route = () => ({
      headers: {
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-remaining': '4900',
        'x-ratelimit-reset': String(reset),
      },
      body: {
        data: { viewer: { login: 'octocat' } },
      },
    });
    await withGitHubQueryCaller('pr-rules:sources', () =>
      github.graphql('query { viewer { login } }', {}, { force: true }),
    );
    await withGitHubQueryCaller('pr-monitor:observe', () =>
      github.graphql('query { viewer { login } }', {}, { force: true }),
    );
    await withGitHubQueryCaller('pr-monitor:observe', () =>
      github.graphql('query { viewer { login } }', {}, { force: true, caller: 'pr.raw:threads' }),
    );
    await github.graphql('query { viewer { login } }', {}, { force: true });

    const callers = new Map(
      githubQueryBudget.spendSnapshot().callers.map((row) => [row.caller, row.queries]),
    );
    assert.equal(callers.get('pr-rules:sources'), 1);
    assert.equal(callers.get('pr-monitor:observe'), 1);
    assert.equal(callers.get('pr.raw:threads'), 1);
    assert.equal(callers.get('github.graphql'), 1);
  });

  test('truncated statusCheckRollup in pr.batch paginates only remaining checks and seeds a complete snapshot', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const queriesSeen: Array<{ query: string; variables: Record<string, unknown> }> = [];
    route = (request) => {
      const parsed = JSON.parse(request.body) as {
        query: string;
        variables: Record<string, unknown>;
      };
      queriesSeen.push(parsed);
      const headers = {
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-remaining': '4900',
        'x-ratelimit-reset': String(reset),
      };
      if (parsed.variables.endCursor === 'checks-cursor-1') {
        return {
          headers,
          body: {
            data: {
              repository: {
                pullRequest: {
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          name: 'ios-e2e',
                          status: 'COMPLETED',
                          conclusion: 'SUCCESS',
                          startedAt: '2026-01-01T00:02:00Z',
                          completedAt: '2026-01-01T00:05:00Z',
                          detailsUrl: 'https://ci/2',
                        },
                      ],
                    },
                  },
                },
              },
              rateLimit: {
                cost: 1,
                remaining: 4900,
                resetAt: new Date(reset * 1000).toISOString(),
              },
            },
          },
        };
      }
      return {
        headers,
        body: {
          data: {
            repository: {
              pr_0: {
                ...openPr,
                title: 'Many checks PR',
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: true, endCursor: 'checks-cursor-1' },
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'unit-tests',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                        startedAt: '2026-01-01T00:00:00Z',
                        completedAt: '2026-01-01T00:01:00Z',
                        detailsUrl: 'https://ci/1',
                      },
                    ],
                  },
                },
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
            rateLimit: { cost: 2, remaining: 4901, resetAt: new Date(reset * 1000).toISOString() },
          },
        },
      };
    };

    const startReqs = fixture.requests.length;
    const seeded = await prefetchPRBatchViaGraphQL(new Map([['org/many-checks', [42]]]));
    assert.deepEqual([...seeded], ['org/many-checks#42']);
    assert.equal(
      fixture.requests.length - startReqs,
      2,
      'only batch query + 1 checks continuation page',
    );
    assert.equal(queriesSeen[1]?.variables.endCursor, 'checks-cursor-1');

    // Non-partial cache hit: getPRRawData with allowPartial=false must NOT trigger per-PR fallback calls.
    const raw = await getPRRawData('org/many-checks', 42, false, { allowPartial: false });
    assert.equal(
      fixture.requests.length - startReqs,
      2,
      'zero fallback calls after continuation completes snapshot',
    );
    assert.equal(raw.partial, undefined);
    assert.equal(raw.checksAvailable, true);
    assert.match(raw.checksStdout, /unit-tests\tpass/);
    assert.match(raw.checksStdout, /ios-e2e\tpass/);
    assert.match(raw.prStateStdout, /Many checks PR/);
  });

  test('truncated reviewThreads in pr.batch paginates only remaining threads and preserves checks', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    route = (request) => {
      const parsed = JSON.parse(request.body) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const headers = {
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-remaining': '4890',
        'x-ratelimit-reset': String(reset),
      };
      if (parsed.variables.endCursor === 'threads-cursor-1') {
        return {
          headers,
          body: {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        isResolved: false,
                        isOutdated: false,
                        comments: {
                          nodes: [
                            {
                              databaseId: 202,
                              author: { login: 'reviewer', __typename: 'User' },
                              body: 'page 2 comment',
                              path: 'src/b.ts',
                              line: 12,
                              createdAt: '2026-01-02T00:00:00Z',
                              url: 'https://github.com/org/many-threads/pull/9#r202',
                              replyTo: null,
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
              rateLimit: {
                cost: 1,
                remaining: 4890,
                resetAt: new Date(reset * 1000).toISOString(),
              },
            },
          },
        };
      }
      return {
        headers,
        body: {
          data: {
            repository: {
              pr_0: {
                ...openPr,
                reviewThreads: {
                  pageInfo: { hasNextPage: true, endCursor: 'threads-cursor-1' },
                  nodes: [
                    {
                      isResolved: false,
                      isOutdated: false,
                      comments: {
                        nodes: [
                          {
                            databaseId: 101,
                            author: { login: 'cursor', __typename: 'Bot' },
                            body: 'page 1 comment',
                            path: 'src/a.ts',
                            line: 5,
                            createdAt: '2026-01-01T00:00:00Z',
                            url: 'https://github.com/org/many-threads/pull/9#r101',
                            replyTo: null,
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
            rateLimit: { cost: 2, remaining: 4891, resetAt: new Date(reset * 1000).toISOString() },
          },
        },
      };
    };

    const startReqs = fixture.requests.length;
    const seeded = await prefetchPRBatchViaGraphQL(new Map([['org/many-threads', [9]]]));
    assert.deepEqual([...seeded], ['org/many-threads#9']);
    const raw = await getPRRawData('org/many-threads', 9, false, { allowPartial: false });
    assert.equal(fixture.requests.length - startReqs, 2);
    assert.equal(raw.partial, undefined);
    assert.match(raw.reviewCommentsStdout, /page 1 comment/);
    assert.match(raw.reviewCommentsStdout, /page 2 comment/);
  });

  test('failed continuation keeps non-truncated PRs seeded and falls back to partial for the truncated PR', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    route = (request) => {
      const parsed = JSON.parse(request.body) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (parsed.variables.endCursor === 'broken-cursor') {
        return { status: 502, body: { message: 'Bad Gateway' } };
      }
      return {
        headers: {
          'x-ratelimit-resource': 'graphql',
          'x-ratelimit-remaining': '4880',
          'x-ratelimit-reset': String(reset),
        },
        body: {
          data: {
            repository: {
              pr_0: {
                ...openPr,
                reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
              pr_1: {
                ...openPr,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: true, endCursor: 'broken-cursor' },
                    nodes: [],
                  },
                },
                reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
            rateLimit: { cost: 2, remaining: 4880, resetAt: new Date(reset * 1000).toISOString() },
          },
        },
      };
    };

    const seeded = await prefetchPRBatchViaGraphQL(new Map([['org/mixed', [1, 2]]]));
    assert.deepEqual([...seeded], ['org/mixed#1']);
    assert.equal(peekRetainedPRRawData('org/mixed', 1)?.partial, undefined);
    assert.equal(peekRetainedPRRawData('org/mixed', 2)?.partial, true);
  });
});
