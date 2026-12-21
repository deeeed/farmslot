import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundSecondaryRepos,
  buildSessionControlPlaneView,
  buildWorkbenchGroups,
  chatSearchMetadata,
  emptyNativeSessionWorkLinks,
  formatPrStackBadge,
  formatPrStackTooltip,
  formatSecondaryReposAccessibleLabel,
  formatSecondaryReposBadge,
  formatSecondaryReposTooltip,
  matchesNativeSessionRepo,
  matchesWorkbenchQuery,
  NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP,
  type NativeSessionPrLink,
  parseGitHubPrWorkLinkFromUrl,
  parseNativeWatchPrRef,
  parseWorkbenchSearchQuery,
  resolveNativeSessionRepos,
  resolveWorkbenchRecordRepos,
  type Run,
  runListSummaryRow,
  runSearchMetadata,
  type SessionControlPlaneSession,
  withDetectedGitLinks,
  type WorkbenchRecord,
} from '../src/index.js';

const AT = '2026-12-21T10:00:00.000Z';
const pr = (repo: string, number: number): NativeSessionPrLink => ({
  host: 'github.com',
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  source: 'auto',
  attachedAt: AT,
});

test('parseGitHubPrWorkLinkFromUrl strictly parses GitHub PR URLs and rejects invalid ones', () => {
  assert.deepEqual(parseGitHubPrWorkLinkFromUrl('https://github.com/deeeed/farmslot/pull/3178'), {
    host: 'github.com',
    repo: 'deeeed/farmslot',
    number: 3178,
    url: 'https://github.com/deeeed/farmslot/pull/3178',
    role: 'linked',
  });
  assert.deepEqual(
    parseGitHubPrWorkLinkFromUrl('https://www.github.com/MetaMask/core/pull/42/files?w=1#diff'),
    {
      host: 'github.com',
      repo: 'MetaMask/core',
      number: 42,
      url: 'https://github.com/MetaMask/core/pull/42',
      role: 'linked',
    },
  );
  for (const valid of [
    'https://github.com/o/r/pull/1/',
    'https://github.com/o/r/pull/99/commits',
    'https://github.com/o/r/pull/99/checks',
  ]) {
    assert.ok(parseGitHubPrWorkLinkFromUrl(valid), valid);
  }
  for (const invalid of [
    '',
    null,
    undefined,
    'http://github.com/o/r/pull/1',
    'https://evil.example/o/r/pull/1',
    'https://github.com.evil.example/o/r/pull/1',
    'https://user@github.com/o/r/pull/1',
    'https://github.com:8443/o/r/pull/1',
    'https://github.com/o/r/issues/1',
    'https://github.com/o/r/pull/0',
    'https://github.com/o/r/pull/1000000000',
    'https://github.com/o/r/pull/12/../../issues/9',
    'https://github.com/o/r/pull/12/extra',
    'https://github.com/../r/pull/12',
    'deeeed/farmslot#12',
  ]) {
    assert.equal(parseGitHubPrWorkLinkFromUrl(invalid), undefined, String(invalid));
  }
  // Watch parser shares strict validation for URLs and rejects traversal segments in shorthand.
  assert.deepEqual(parseNativeWatchPrRef('https://github.com/o/r/pull/7/files'), {
    repo: 'o/r',
    number: 7,
  });
  assert.equal(parseNativeWatchPrRef('o/..#7'), undefined);
});

test('resolveNativeSessionRepos follows explicit -> cwd -> sole PR -> project and lists secondary repos', () => {
  // 1. Explicit wins over cwd, sole PR, and project.
  assert.deepEqual(
    resolveNativeSessionRepos(
      {
        repo: 'org/explicit',
        project: 'proj',
        prs: [pr('org/explicit', 1), pr('org/Other', 2), pr('org/other', 3), pr('org/third', 4)],
      },
      { repo: 'org/cwd' },
    ),
    { primaryRepo: 'org/explicit', secondaryRepos: ['org/Other', 'org/third'] },
  );

  // 2. Cwd git repo wins over sole PR and project when explicit is absent.
  assert.deepEqual(
    resolveNativeSessionRepos(
      { project: 'proj', prs: [pr('org/pr-only', 1)] },
      { repo: 'org/cwd' },
    ),
    { primaryRepo: 'org/cwd', secondaryRepos: ['org/pr-only'] },
  );

  // 3. Sole linked PR repo wins over project when explicit and cwd are absent.
  assert.deepEqual(
    resolveNativeSessionRepos({
      project: 'proj',
      prs: [pr('MetaMask/Core', 1), pr('metamask/core', 2)],
    }),
    { primaryRepo: 'MetaMask/Core', secondaryRepos: [] },
  );

  // 4. Multi-repo PRs do not fabricate a primary repo; fall back to project and expose all PR repos as secondary.
  assert.deepEqual(
    resolveNativeSessionRepos({
      project: 'farmslot',
      prs: [pr('org/a', 1), pr('org/b', 2)],
    }),
    { primaryRepo: 'farmslot', secondaryRepos: ['org/a', 'org/b'] },
  );

  // 5. No explicit, no cwd, multi-repo PRs, no project -> primaryRepo undefined, both repos in secondaryRepos.
  assert.deepEqual(resolveNativeSessionRepos({ prs: [pr('org/a', 1), pr('org/b', 2)] }), {
    secondaryRepos: ['org/a', 'org/b'],
  });

  // 6. Overflow PRs break sole-repo assumption and surface in secondaryRepos.
  assert.deepEqual(
    resolveNativeSessionRepos({ project: 'proj', prs: [pr('org/a', 1)] }, undefined, [
      pr('org/overflow', 21),
    ]),
    { primaryRepo: 'proj', secondaryRepos: ['org/a', 'org/overflow'] },
  );
});

test('withDetectedGitLinks fills unset repo from cwd then sole linked PR without touching explicit repo or project', () => {
  const base = emptyNativeSessionWorkLinks();
  assert.equal(
    withDetectedGitLinks({ ...base, prs: [pr('org/sole', 5)], project: 'proj' }, undefined).repo,
    'org/sole',
  );
  assert.equal(
    withDetectedGitLinks({ ...base, prs: [pr('org/sole', 5)] }, { repo: 'org/cwd' }).repo,
    'org/cwd',
  );
  assert.equal(
    withDetectedGitLinks(
      { ...base, repo: 'org/explicit', prs: [pr('org/sole', 5)] },
      { repo: 'org/cwd' },
    ).repo,
    'org/explicit',
  );
  assert.equal(
    withDetectedGitLinks(
      { ...base, project: 'proj', prs: [pr('org/a', 1), pr('org/b', 2)] },
      undefined,
    ).repo,
    undefined,
  );
});

test('repo: search matches primary repo, project fallback, and every linked PR repo', () => {
  assert.equal(matchesNativeSessionRepo('org/b', 'org/a', [pr('org/a', 1), pr('org/b', 2)]), true);
  assert.equal(matchesNativeSessionRepo('proj', undefined, [], 'proj'), true);
  assert.equal(matchesNativeSessionRepo('org/c', 'org/a', [pr('org/b', 2)]), false);

  const record: WorkbenchRecord = {
    key: 'native:local/00000001-0000-4000-8000-000000000000',
    ref: {
      entity: 'native',
      executionNodeId: 'local',
      sessionId: '00000001-0000-4000-8000-000000000000',
    },
    archetype: 'native-chat',
    title: 'Multi-repo chat',
    roles: {},
    executionCount: 1,
    links: {
      prs: [
        { repo: 'deeeed/farmslot', number: 10 },
        { repo: 'MetaMask/core', number: 20 },
      ],
      prCount: 2,
      ticketCount: 0,
      runCount: 0,
      dropCount: 0,
    },
    tmuxLinkCount: 0,
    workspace: { repo: 'deeeed/farmslot', secondaryRepos: ['MetaMask/core'] },
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: AT,
    revision: '1',
  };
  const meta = chatSearchMetadata(
    {
      ...emptyNativeSessionWorkLinks(),
      repo: 'deeeed/farmslot',
      prs: [pr('deeeed/farmslot', 10), pr('MetaMask/core', 20)],
    },
    undefined,
    undefined,
    false,
    [pr('MetaMask/overflow', 99)],
  );
  for (const repo of ['deeeed/farmslot', 'metamask/core', 'metamask/overflow']) {
    const parsed = parseWorkbenchSearchQuery(`repo:${repo}`);
    assert.ok(parsed.ok);
    assert.equal(matchesWorkbenchQuery(record, meta, parsed.value), true, repo);
  }
  const miss = parseWorkbenchSearchQuery('repo:other/repo');
  assert.ok(miss.ok);
  assert.equal(matchesWorkbenchQuery(record, meta, miss.value), false);
});

test('Repo view keeps one row per session with exact unique counts and badge formatters stay consistent', () => {
  const s1: SessionControlPlaneSession = {
    id: '00000001-0000-4000-8000-000000000000',
    executionNodeId: 'local',
    state: 'running',
    name: 'multi-pr',
    workLinks: {
      ...emptyNativeSessionWorkLinks(),
      repo: 'deeeed/farmslot',
      prs: [pr('deeeed/farmslot', 1), pr('MetaMask/core', 2), pr('MetaMask/mobile', 3)],
    },
  };
  const s2: SessionControlPlaneSession = {
    id: '00000002-0000-4000-8000-000000000000',
    executionNodeId: 'local',
    state: 'idle',
    name: 'sole-pr',
    workLinks: { ...emptyNativeSessionWorkLinks(), prs: [pr('MetaMask/core', 9)] },
  };
  const view = buildSessionControlPlaneView([s1, s1, s2], 'project');
  assert.deepEqual(
    view.groups.map((g) => [g.label, g.rollup.total, g.nodes.map((n) => n.session.name)]),
    [
      ['deeeed/farmslot', 1, ['multi-pr']],
      ['MetaMask/core', 1, ['sole-pr']],
    ],
  );

  const wbRecord: WorkbenchRecord = {
    key: 'native:local/00000001-0000-4000-8000-000000000000',
    ref: {
      entity: 'native',
      executionNodeId: 'local',
      sessionId: '00000001-0000-4000-8000-000000000000',
    },
    archetype: 'native-chat',
    title: 'Multi',
    roles: {},
    executionCount: 1,
    links: {
      prs: [
        { repo: 'deeeed/farmslot', number: 1 },
        { repo: 'MetaMask/core', number: 2 },
      ],
      prCount: 2,
      ticketCount: 0,
      runCount: 0,
      dropCount: 0,
    },
    tmuxLinkCount: 0,
    workspace: { repo: 'deeeed/farmslot', secondaryRepos: ['MetaMask/core', 'MetaMask/mobile'] },
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: AT,
    revision: '1',
  };
  const wbGroups = buildWorkbenchGroups([wbRecord, wbRecord], 'project');
  assert.equal(wbGroups.length, 1);
  assert.equal(wbGroups[0]?.count, 1);
  assert.deepEqual(resolveWorkbenchRecordRepos(wbRecord), {
    primaryRepo: 'deeeed/farmslot',
    secondaryRepos: ['MetaMask/core', 'MetaMask/mobile'],
  });

  assert.equal(formatSecondaryReposBadge(1), '+1 repo');
  assert.equal(formatSecondaryReposBadge(2), '+2 repos');
  assert.equal(
    formatSecondaryReposTooltip('deeeed/farmslot', ['MetaMask/core', 'MetaMask/mobile']),
    'Repos: deeeed/farmslot, MetaMask/core, MetaMask/mobile',
  );
  assert.equal(
    formatSecondaryReposAccessibleLabel('deeeed/farmslot', ['MetaMask/core']),
    '+1 repo: deeeed/farmslot, MetaMask/core',
  );
  assert.equal(formatPrStackBadge(2), '+1 PR');
  assert.equal(formatPrStackBadge(4), '+3 PRs');
  assert.equal(
    formatPrStackTooltip(
      [
        { repo: 'deeeed/farmslot', number: 10 },
        { repo: 'MetaMask/core', number: 20 },
      ],
      4,
    ),
    'PRs (4): deeeed/farmslot#10, MetaMask/core#20, +2 more',
  );

  // Overflow secondaryRepos prevents misclassifying 20 PRs in repo A as a sole-repo session.
  const overflowSession: SessionControlPlaneSession = {
    id: '00000003-0000-4000-8000-000000000000',
    executionNodeId: 'local',
    state: 'running',
    name: 'overflow-multi',
    workLinks: {
      ...emptyNativeSessionWorkLinks(),
      project: 'umbrella',
      prs: [pr('org/a', 1), pr('org/a', 2)],
    },
    secondaryRepos: ['org/a', 'org/overflow'],
  };
  const overflowGroups = buildSessionControlPlaneView([overflowSession], 'project').groups;
  assert.deepEqual(
    overflowGroups.map((g) => g.label),
    ['umbrella'],
  );
  // chatSearchMetadata + matchesWorkbenchQuery honors projectedSecondaryRepos for repo: search.
  const overflowMeta = chatSearchMetadata(
    overflowSession.workLinks,
    undefined,
    undefined,
    false,
    undefined,
    overflowSession.secondaryRepos,
  );
  const overflowQuery = parseWorkbenchSearchQuery('repo:org/overflow');
  assert.ok(overflowQuery.ok);
  assert.equal(matchesWorkbenchQuery(wbRecord, overflowMeta, overflowQuery.value), true);
});

test('boundSecondaryRepos caps list previews while retaining exact count and tooltip suffix', () => {
  const many = Array.from({ length: 14 }, (_, i) => `org/repo-${i + 1}`);
  const bounded = boundSecondaryRepos(many);
  assert.equal(bounded.secondaryRepos.length, NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP);
  assert.equal(bounded.secondaryRepoCount, 14);
  assert.equal(
    formatSecondaryReposTooltip('org/main', bounded.secondaryRepos, bounded.secondaryRepoCount),
    `Repos: org/main, ${many.slice(0, 10).join(', ')}, +4 more`,
  );
  assert.equal(
    formatSecondaryReposAccessibleLabel(
      'org/main',
      bounded.secondaryRepos,
      bounded.secondaryRepoCount,
    ),
    `+14 repos: org/main, ${many.slice(0, 10).join(', ')}, +4 more`,
  );
});

test('runSearchMetadata uses sole-PR repo fallback and runListSummaryRow preserves prPublications', () => {
  const run: Run = {
    id: 'run-sole-pr',
    familyId: 'fam-sole-pr',
    lane: 'production',
    flowType: 'dev',
    project: 'umbrella',
    branch: 'feat/sole-pr',
    ticketOrPr: 'PR-10',
    slotId: null,
    taskFile: null,
    status: 'monitoring',
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'opus',
      runner: 'claude',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    prPublications: [
      { pr: { host: 'github.com', repo: 'org/a', number: 10 }, publishedAt: AT },
      { pr: { host: 'github.com', repo: 'org/a', number: 11 }, publishedAt: AT },
    ],
    createdAt: AT,
    startedAt: AT,
    updatedAt: AT,
  };
  const summary = runListSummaryRow(run);
  assert.deepEqual(summary.prPublications, run.prPublications);

  const meta = runSearchMetadata(summary, false);
  assert.equal(meta.repo, 'org/a');
  const dummyRecord: WorkbenchRecord = {
    key: 'run:run-sole-pr',
    ref: { entity: 'run', runId: 'run-sole-pr' },
    archetype: 'run',
    title: 'Run sole PR',
    roles: {},
    executionCount: 1,
    links: {
      prs: [{ repo: 'org/a', number: 10 }],
      prCount: 2,
      ticketCount: 1,
      runCount: 0,
      dropCount: 0,
    },
    tmuxLinkCount: 0,
    workspace: { project: 'umbrella', repo: 'org/a' },
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: AT,
    revision: '1',
  };
  const hitA = parseWorkbenchSearchQuery('repo:org/a');
  const hitUmbrella = parseWorkbenchSearchQuery('repo:umbrella');
  assert.ok(hitA.ok && hitUmbrella.ok);
  assert.equal(matchesWorkbenchQuery(dummyRecord, meta, hitA.value), true);
  assert.equal(matchesWorkbenchQuery(dummyRecord, meta, hitUmbrella.value), false);
});
