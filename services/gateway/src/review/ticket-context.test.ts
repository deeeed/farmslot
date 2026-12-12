import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PR_TICKET_SEPARATOR } from '../dispatch/scope-ticket.js';
import { makeRun } from '../methods/run/test-fixtures.js';
import { materializeReviewWorkspaceTask } from '../review-workspaces/task.js';
import { withReviewWorkspaceTaskFixture } from '../review-workspaces/task-fixture.test-support.js';
import { buildReviewExecutionContract } from '../tasks/writer.js';

import {
  prefetchReviewTicketContext,
  sanitizeTicketText,
  selectLinkedJiraKeys,
  TICKET_CONTEXT_ARTIFACT,
  writeReviewTicketContextForRun,
} from './ticket-context.js';

test('selectLinkedJiraKeys puts the closed key first, then title, branch, and body mentions respecting project prefix and deduping', () => {
  const { keys } = selectLinkedJiraKeys({
    projectPrefix: 'ABC',
    baseUrl: 'https://jira.example.test',
    title: '[abc-101] Fix settlement rounding (see XYZ-999)',
    branch: 'fix/abc-202_abc-101-rounding',
    body: [
      'Fixes https://jira.example.test/browse/ABC-303 and ABC-101.',
      'Ignores XABC-404, ABC-505a, ABC-0, RFC-123, AC-1, and ABC-404 (over bound).',
    ].join('\n'),
  });

  assert.deepEqual(keys, ['ABC-303', 'ABC-101', 'ABC-202']);
});

test('selectLinkedJiraKeys puts explicit keys before mentions and respects custom maxTickets bound', () => {
  const { keys } = selectLinkedJiraKeys({
    projectPrefix: 'ABC',
    explicitKeys: ['abc-900', 'XYZ-12'],
    title: 'ABC-100 title',
    branch: 'feat/abc-200',
    body: 'ABC-300 body',
    maxTickets: 2,
  });

  assert.deepEqual(keys, ['ABC-900', 'ABC-100']);
});

test('selectLinkedJiraKeys falls back to Jira browse URLs when projectPrefix is omitted', () => {
  const { keys } = selectLinkedJiraKeys({
    baseUrl: 'https://jira.example.test/',
    title: 'Fix bug ABC-111 without prefix config',
    branch: 'fix/abc-222',
    body: [
      'Linked: https://jira.example.test/browse/ABC-333?focusedCommentId=5',
      'Other host: https://other.example.test/browse/ABC-444',
      'Bare prose: ABC-555 and AC-1',
    ].join('\n'),
  });

  assert.deepEqual(keys, ['ABC-333']);
});

test('prefetchReviewTicketContext fetches summary, status, description, AC and redacts secrets', async () => {
  const fakeToken = 'ATATT3xFfGF0secretTokenValue1234567890';
  const fakeEmail = 'bot@example.test';
  const basicAuth = Buffer.from(`${fakeEmail}:${fakeToken}`).toString('base64');
  const calls: Array<{ key: string; includeComments?: boolean; timeoutMs?: number }> = [];

  const result = await prefetchReviewTicketContext(
    {
      jira: { project: 'ABC', base_url: 'https://jira.example.test/' },
      title: 'feat(billing): enforce ABC-123 cap',
      branch: 'feat/abc-123-billing-cap',
      body: 'Implements ABC-123.',
      timeoutMs: 5_000,
    },
    {
      resolveAuth: () => ({
        email: fakeEmail,
        token: fakeToken,
        emailVar: 'JIRA_EMAIL',
        tokenVar: 'JIRA_API_TOKEN',
      }),
      fetchIssue: async (key, _config, opts) => {
        calls.push({ key, includeComments: opts?.includeComments, timeoutMs: opts?.timeoutMs });
        return {
          source: 'jira',
          jiraKey: key,
          title: 'Enforce billing cap',
          status: 'In Progress',
          issueType: 'Story',
          affectedArea: 'Billing',
          labels: ['backend', 'v2'],
          acceptanceCriteria: [
            'Cap applies before settlement.',
            `Never echo Authorization: Basic ${basicAuth}`,
          ],
          description: `Details with leaked token ${fakeToken} and API_KEY=SuperSecretValue123456789\u0000.`,
        };
      },
    },
  );

  assert(result);
  assert.equal(result.artifactPath, TICKET_CONTEXT_ARTIFACT);
  assert.deepEqual(result.keys, ['ABC-123']);
  assert.deepEqual(calls, [{ key: 'ABC-123', includeComments: false, timeoutMs: 5_000 }]);

  assert.match(result.markdown, /# Frozen Ticket Context/);
  assert.match(result.markdown, /## ABC-123: Enforce billing cap/);
  assert.match(result.markdown, /- \*\*Status:\*\* In Progress/);
  assert.match(result.markdown, /- \*\*Type:\*\* Story/);
  assert.match(result.markdown, /- \*\*Affected Area:\*\* Billing/);
  assert.match(result.markdown, /- Cap applies before settlement\./);
  assert.doesNotMatch(result.markdown, new RegExp(fakeToken));
  assert.doesNotMatch(result.markdown, new RegExp(basicAuth));
  assert.doesNotMatch(result.markdown, /SuperSecretValue123456789/);
  assert.doesNotMatch(result.markdown, /\u0000/);
  assert.match(result.markdown, /\[REDACTED\]/);

  assert.match(
    result.inlineSummary,
    /Frozen ticket context \(fetched by gateway\): `artifacts\/ticket-context\.md`/,
  );
  assert.match(
    result.inlineSummary,
    /\*\*ABC-123\*\* \(In Progress\) — Enforce billing cap \[2 AC\]/,
  );
});

test('prefetchReviewTicketContext never fetches a follow-up key and records the chosen scope source', async () => {
  const fetched: string[] = [];
  const warnings: string[] = [];
  const deps = {
    resolveAuth: () => ({
      email: 'bot@example.test',
      token: 'token-value',
      emailVar: 'E',
      tokenVar: 'T',
    }),
    fetchIssue: async (key: string) => {
      fetched.push(key);
      return { source: 'jira' as const, jiraKey: key, title: `Ticket ${key}` };
    },
    warn: (message: string) => warnings.push(message),
  };
  const jira = { project: 'ABC', base_url: 'https://jira.example.test' };

  const followUpOnly = await prefetchReviewTicketContext(
    {
      jira,
      title: 'chore: upgrade example-lib to 29.0.0',
      body: 'Upgrade example-lib.\n\nFollow-up: ABC-7 tracks the docs migration.',
    },
    deps,
  );
  assert.equal(followUpOnly, null);
  assert.deepEqual(fetched, []);
  assert.deepEqual(warnings, [
    '[review-ticket-context] no scope ticket; skipped ABC-7 (the PR body marks it as follow-up or related work)',
  ]);

  const closes = await prefetchReviewTicketContext(
    {
      jira,
      title: 'fix: guard empty order list',
      body: 'Follow-up: ABC-2 tracks cleanup.\nCloses ABC-1',
    },
    deps,
  );
  assert(closes);
  assert.deepEqual(fetched, ['ABC-1']);
  assert.match(
    closes.markdown,
    /## Scope ticket selection\n\n- ABC-1: chosen because the PR body closes or fixes it\.\n- ABC-2: skipped because the PR body marks it as follow-up or related work\./,
  );
  assert.match(closes.inlineSummary, /### Scope ticket selection\n\n- ABC-1: chosen because/);
});

test('prefetchReviewTicketContext fails open when jira config or credentials are absent', async () => {
  let fetchCalls = 0;
  const warnings: string[] = [];

  const noConfig = await prefetchReviewTicketContext(
    { jira: undefined, title: 'ABC-123 fix', branch: 'fix/abc-123', body: 'ABC-123' },
    {
      fetchIssue: async () => {
        fetchCalls += 1;
        return {};
      },
    },
  );
  assert.equal(noConfig, null);
  assert.equal(fetchCalls, 0);

  const noCreds = await prefetchReviewTicketContext(
    { jira: { project: 'ABC', base_url: 'https://jira.example.test' }, title: 'ABC-123 fix' },
    {
      resolveAuth: () => ({
        email: undefined,
        token: undefined,
        emailVar: 'JIRA_EMAIL',
        tokenVar: 'JIRA_API_TOKEN',
      }),
      fetchIssue: async () => {
        fetchCalls += 1;
        return {};
      },
      warn: (msg) => warnings.push(msg),
    },
  );
  assert.equal(noCreds, null);
  assert.equal(fetchCalls, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /JIRA_EMAIL/);
});

test('prefetchReviewTicketContext fails open on HTTP errors and timeouts and preserves partial successes', async () => {
  const warnings: string[] = [];
  const fakeToken = 'raw-secret-token-value-987654';

  const partial = await prefetchReviewTicketContext(
    {
      jira: { project: 'ABC', base_url: 'https://jira.example.test' },
      title: 'ABC-1 and ABC-2',
      timeoutMs: 300,
    },
    {
      resolveAuth: () => ({
        email: 'bot@example.test',
        token: fakeToken,
        emailVar: 'JIRA_EMAIL',
        tokenVar: 'JIRA_API_TOKEN',
      }),
      fetchIssue: async (key) => {
        if (key === 'ABC-1') {
          throw new Error(`HTTP 503 with leaked ${fakeToken}`);
        }
        return {
          source: 'jira',
          jiraKey: key,
          title: 'Second ticket succeeded',
          status: 'Open',
          description: 'Full details.',
          acceptanceCriteria: ['Works offline.'],
        };
      },
      warn: (msg) => warnings.push(msg),
    },
  );

  assert(partial);
  assert.deepEqual(partial.keys, ['ABC-2']);
  // The preferred ticket's criteria are missing: the review must see scope as unverified.
  assert.match(
    partial.markdown,
    /Scope unverified: Jira did not return ABC-1, the preferred scope ticket/,
  );
  assert.match(partial.markdown, /- ABC-1: chosen because [^\n]*; lookup failed \(HTTP 503/);
  assert.match(partial.inlineSummary, /Scope unverified: Jira did not return ABC-1/);
  assert.doesNotMatch(partial.markdown, new RegExp(fakeToken));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], new RegExp(fakeToken));
  assert.match(warnings[0], /\[REDACTED\]/);

  let aborted = false;
  const timedOut = await prefetchReviewTicketContext(
    {
      jira: { project: 'ABC', base_url: 'https://jira.example.test' },
      title: 'ABC-999',
      timeoutMs: 250,
    },
    {
      resolveAuth: () => ({
        email: 'bot@example.test',
        token: fakeToken,
        emailVar: 'JIRA_EMAIL',
        tokenVar: 'JIRA_API_TOKEN',
      }),
      fetchIssue: (_key, _config, opts) =>
        new Promise((_resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 5_000);
          const onAbort = () => {
            aborted = true;
            clearTimeout(keepAlive);
            reject(
              opts?.signal?.reason ??
                Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
            );
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      warn: (msg) => warnings.push(msg),
    },
  );

  assert.equal(timedOut, null);
  assert.equal(aborted, true);
  assert.match(warnings.at(-1) ?? '', /timed out/i);
});

test('sanitizeTicketText removes a pasted URL password with shell operators in it', () => {
  assert.equal(
    sanitizeTicketText('Repro on postgres://app:Fixture&Pass;(42)@db.example/app, then retry.'),
    'Repro on postgres://app:[REDACTED]@db.example/app, then retry.',
  );
});

test('sanitizeTicketText strips auth headers and control characters', () => {
  const cleaned = sanitizeTicketText(
    'Header Authorization: Bearer secret-bearer-123456\r\nLine\u0007two',
  );
  assert.equal(cleaned, 'Header Authorization: Bearer [REDACTED]\nLinetwo');
});

test('materializeReviewWorkspaceTask freezes artifacts/ticket-context.md and surfaces it in TASK.md and prompt', async () => {
  await withReviewWorkspaceTaskFixture(async (f) => {
    f.project.projectJson.jira = {
      project: 'ABC',
      base_url: 'https://jira.example.test',
    };
    f.subject.title = 'fix(api): handle ABC-456 retry limit';
    f.subject.branch = 'fix/abc-456-retry-limit';
    f.subject.body = 'Implements ABC-456.';

    let prefetchCalls = 0;
    const deps = {
      ...f.deps,
      prefetchTicketContext: async (input: Parameters<typeof prefetchReviewTicketContext>[0]) => {
        prefetchCalls += 1;
        return prefetchReviewTicketContext(input, {
          resolveAuth: () => ({
            email: 'bot@example.test',
            token: 'token-value-123456',
            emailVar: 'JIRA_EMAIL',
            tokenVar: 'JIRA_API_TOKEN',
          }),
          fetchIssue: async (key) => ({
            source: 'jira',
            jiraKey: key,
            title: 'Retry limit should cap backoff',
            status: 'In Review',
            issueType: 'Bug',
            description: 'Cap retries at 3 attempts.',
            acceptanceCriteria: ['Stop after 3 retries.', 'Log final failure reason.'],
          }),
        });
      },
    };

    const launch = await materializeReviewWorkspaceTask(f.run.id, f.subject, deps);
    assert.equal(prefetchCalls, 1);

    const taskTicketContext = await readFile(path.join(f.task, TICKET_CONTEXT_ARTIFACT), 'utf8');
    assert.match(taskTicketContext, /## ABC-456: Retry limit should cap backoff/);
    assert.match(taskTicketContext, /- \*\*Status:\*\* In Review/);
    assert.match(taskTicketContext, /- Stop after 3 retries\./);

    const viewerTicketContext = await readFile(
      path.join(path.dirname(launch.taskFile), TICKET_CONTEXT_ARTIFACT),
      'utf8',
    );
    assert.equal(viewerTicketContext, taskTicketContext);

    const taskMd = await readFile(launch.taskFile, 'utf8');
    assert.match(
      taskMd,
      /Frozen ticket context \(fetched by gateway\): artifacts\/ticket-context\.md/,
    );
    assert.match(taskMd, /\*\*ABC-456\*\* \(In Review\) — Retry limit should cap backoff/);
    assert.match(launch.prompt, /artifacts\/ticket-context\.md/);
    assert.match(launch.prompt, /do not query the issue tracker directly/);

    // Retrying materialization reuses the frozen snapshot without re-querying Jira.
    const retry = await materializeReviewWorkspaceTask(f.run.id, f.subject, deps);
    assert.equal(prefetchCalls, 1);
    assert.deepEqual(retry, launch);
  });
});

test('materializeReviewWorkspaceTask fails open when Jira pre-fetch throws or project has no jira config', async () => {
  await withReviewWorkspaceTaskFixture(async (f) => {
    f.project.projectJson.jira = {
      project: 'ABC',
      base_url: 'https://jira.example.test',
    };
    f.subject.title = 'fix(api): ABC-789 outage test';

    const launch = await materializeReviewWorkspaceTask(f.run.id, f.subject, {
      ...f.deps,
      prefetchTicketContext: async () => {
        throw new Error('simulated gateway Jira failure');
      },
    });

    const taskMd = await readFile(launch.taskFile, 'utf8');
    assert.doesNotMatch(taskMd, /artifacts\/ticket-context\.md/);
    await assert.rejects(readFile(path.join(f.task, TICKET_CONTEXT_ARTIFACT)), { code: 'ENOENT' });
  });
});

test('writeReviewTicketContextForRun writes frozen artifact and buildReviewExecutionContract surfaces it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-ticket-writer-'));
  try {
    const run = makeRun({
      id: 'slot-review-test',
      flowType: 'review-pr',
      project: 'example',
      ticketOrPr: 'example/repo#42',
      branch: 'fix/abc-321-cache',
      ticketData: {
        source: 'github',
        title: 'fix: ABC-321 invalidate stale cache',
        description: 'PR body text',
        acceptanceCriteria: [],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
      },
    });

    const context = await writeReviewTicketContextForRun(
      dir,
      { project: 'ABC', base_url: 'https://jira.example.test' },
      run,
      run.branch,
      async (input) =>
        prefetchReviewTicketContext(input, {
          resolveAuth: () => ({
            email: 'bot@example.test',
            token: 'token-value-123456',
            emailVar: 'JIRA_EMAIL',
            tokenVar: 'JIRA_API_TOKEN',
          }),
          fetchIssue: async (key) => ({
            source: 'jira',
            jiraKey: key,
            title: 'Invalidate stale cache on write',
            status: 'In Progress',
            description: 'Cache must expire immediately.',
            acceptanceCriteria: ['Writes clear matching cache key.'],
          }),
        }),
    );

    assert(context);
    const written = await readFile(path.join(dir, TICKET_CONTEXT_ARTIFACT), 'utf8');
    assert.match(written, /## ABC-321: Invalidate stale cache on write/);

    const contract = buildReviewExecutionContract(run, [], [], context);
    assert.match(contract, /## Frozen ticket context/);
    assert.match(contract, /artifacts\/ticket-context\.md/);
    assert.match(contract, /\*\*ABC-321\*\* \(In Progress\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selectLinkedJiraKeys never cuts dispatch keys when the PR body closes more tickets', () => {
  const { keys } = selectLinkedJiraKeys({
    projectPrefix: 'ABC',
    explicitKeys: ['ABC-1'],
    body: 'Fixes ABC-2\nFixes ABC-3\nFixes ABC-4',
    maxTickets: 3,
  });
  assert.deepEqual(keys, ['ABC-1', 'ABC-2', 'ABC-3']);
});

test('slot review reads PR-body tickets from the PR text, not as dispatch refs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-ticket-scope-'));
  try {
    // A previous PR fetch promoted the browse link to the run ticket.
    const run = makeRun({
      id: 'slot-review-scope',
      flowType: 'review-pr',
      project: 'example',
      ticketOrPr: 'example/repo#43',
      branch: 'chore/upgrade-lib',
      ticketData: {
        source: 'both',
        title: 'chore: upgrade example-lib',
        description: 'Background: https://jira.example.test/browse/ABC-7\n\nRelated: ABC-7',
        acceptanceCriteria: [],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
        jiraKey: 'ABC-7',
        linkedTickets: [
          {
            ref: 'ABC-7',
            url: 'https://jira.example.test/browse/ABC-7',
            title: 'Docs migration',
            description: '',
            source: 'jira',
            fromPrBody: true,
          },
        ],
      },
    });
    const fetched: string[] = [];
    const warnings: string[] = [];
    const context = await writeReviewTicketContextForRun(
      dir,
      { project: 'ABC', base_url: 'https://jira.example.test' },
      run,
      run.branch,
      async (input) =>
        prefetchReviewTicketContext(input, {
          resolveAuth: () => ({
            email: 'bot@example.test',
            token: 'token-value-123456',
            emailVar: 'JIRA_EMAIL',
            tokenVar: 'JIRA_API_TOKEN',
          }),
          fetchIssue: async (key) => {
            fetched.push(key);
            return { source: 'jira', jiraKey: key, title: 't', description: '' };
          },
          warn: (msg) => warnings.push(msg),
        }),
    );
    assert.equal(context, null);
    assert.deepEqual(fetched, []);
    assert.match(warnings.join('\n'), /skipped ABC-7/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selectLinkedJiraKeys keeps every dispatch key even beyond maxTickets', () => {
  const { keys } = selectLinkedJiraKeys({
    projectPrefix: 'ABC',
    explicitKeys: ['ABC-1', 'ABC-2', 'ABC-3'],
    body: 'Fixes ABC-4',
    maxTickets: 2,
  });
  assert.deepEqual(keys, ['ABC-1', 'ABC-2', 'ABC-3']);
});

test('without a project prefix, a linked key the PR also names as related is skipped', () => {
  const selection = selectLinkedJiraKeys({
    baseUrl: 'https://jira.example.test',
    title: 'chore: upgrade example-lib',
    body: 'Background: https://jira.example.test/browse/ABC-7\n\nRelated: ABC-7',
  });
  assert.deepEqual(selection.keys, []);
  assert.equal(selection.skipped[0]?.key, 'ABC-7');
});

test('slot review reads the PR body without the appended Jira description', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-ticket-body-'));
  try {
    const prBody = 'Implements https://jira.example.test/browse/ABC-7';
    const jiraDescription = 'Refs: ABC-9 for the older design.';
    // fetchPRData appends the primary ticket's description to the PR body.
    const run = makeRun({
      id: 'slot-review-body',
      flowType: 'review-pr',
      project: 'example',
      ticketOrPr: 'example/repo#44',
      branch: 'feat/export',
      ticketData: {
        source: 'both',
        title: 'feat: export',
        // Task preparation may append more context after the ticket description.
        description: `${prBody}${PR_TICKET_SEPARATOR}${jiraDescription}\n\nAdditional Farmslot context:\nSee ABC-11.`,
        acceptanceCriteria: [],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
        jiraKey: 'ABC-7',
        linkedTickets: [
          {
            ref: 'ABC-7',
            url: 'https://jira.example.test/browse/ABC-7',
            title: 'Export',
            description: jiraDescription,
            source: 'jira',
            fromPrBody: true,
          },
        ],
      },
    });
    const fetched: string[] = [];
    await writeReviewTicketContextForRun(
      dir,
      { project: 'ABC', base_url: 'https://jira.example.test' },
      run,
      run.branch,
      async (input) =>
        prefetchReviewTicketContext(input, {
          resolveAuth: () => ({
            email: 'bot@example.test',
            token: 'token-value-123456',
            emailVar: 'JIRA_EMAIL',
            tokenVar: 'JIRA_API_TOKEN',
          }),
          fetchIssue: async (key) => {
            fetched.push(key);
            return { source: 'jira', jiraKey: key, title: 't', description: '' };
          },
        }),
    );
    assert.deepEqual(fetched, ['ABC-7']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('without a project prefix, a same-key link to another Jira instance does not skip the linked key', () => {
  const { keys } = selectLinkedJiraKeys({
    baseUrl: 'https://jira.example.test',
    body: [
      'Implements https://jira.example.test/browse/ABC-7',
      'Related: https://partner.example.test/browse/ABC-7',
    ].join('\n'),
  });
  assert.deepEqual(keys, ['ABC-7']);
});

test('slot review keeps a PR body that starts with the pasted ticket description', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'review-ticket-pasted-'));
  try {
    const jiraDescription = 'Export orders as CSV.';
    const prBody = `${jiraDescription}\n\nCloses https://jira.example.test/browse/ABC-7`;
    const run = makeRun({
      id: 'slot-review-pasted',
      flowType: 'review-pr',
      project: 'example',
      ticketOrPr: 'example/repo#45',
      branch: 'feat/export',
      ticketData: {
        source: 'both',
        title: 'feat: export',
        description: `${prBody}${PR_TICKET_SEPARATOR}${jiraDescription}`,
        acceptanceCriteria: [],
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
        jiraKey: 'ABC-7',
        linkedTickets: [
          {
            ref: 'ABC-7',
            url: 'https://jira.example.test/browse/ABC-7',
            title: 'Export',
            description: jiraDescription,
            source: 'jira',
            fromPrBody: true,
          },
        ],
      },
    });
    const fetched: string[] = [];
    await writeReviewTicketContextForRun(
      dir,
      { base_url: 'https://jira.example.test' },
      run,
      run.branch,
      async (input) =>
        prefetchReviewTicketContext(input, {
          resolveAuth: () => ({
            email: 'bot@example.test',
            token: 'token-value-123456',
            emailVar: 'JIRA_EMAIL',
            tokenVar: 'JIRA_API_TOKEN',
          }),
          fetchIssue: async (key) => {
            fetched.push(key);
            return { source: 'jira', jiraKey: key, title: 't', description: '' };
          },
        }),
    );
    assert.deepEqual(fetched, ['ABC-7']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('without a project prefix, a link label pointing at another Jira instance does not skip the key', () => {
  const { keys } = selectLinkedJiraKeys({
    baseUrl: 'https://jira.example.test',
    body: [
      'Implements https://jira.example.test/browse/ABC-7',
      'Related: [ABC-7](https://partner.example.test/browse/ABC-7)',
    ].join('\n'),
  });
  assert.deepEqual(keys, ['ABC-7']);
});
