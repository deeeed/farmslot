import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  applyNativeSessionLinksUpdate,
  emptyNativeSessionWorkLinks,
  Methods,
  normalizeNativeSessionSearchParams,
  normalizeWorkbenchListParams,
  type Principal,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'session-links-multi-repo-'));
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
});

const liveReads = new Map<string, Record<string, unknown>>();
const realNativeNode = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...realNativeNode,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params: { executionNodeId?: string; sessionId?: string },
    ) => {
      if (method === Methods.NATIVE_SESSION_READ) {
        const key = `${params.executionNodeId ?? 'local'}/${params.sessionId}`;
        const session = liveReads.get(key);
        if (!session) throw new Error(`Missing mock session ${key}`);
        return { session };
      }
      return {};
    },
  },
});

const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { setClipsDirForTests } = await import('../methods/clip.js');
const links = await import('./session-links.js');
const drops = await import('./session-drop-push.js');
const { effectiveWorkLinks, SessionLinksIndex } = await import('./session-links-store.js');
const { searchSessionLinks } = await import('./session-links-search.js');
const { nativeSessionWatchRoute, startNativeSessionWatches, stopNativeSessionWatches } =
  await import('./session-watches-route.js');
const { buildNativeItem } = await import('../workbench/projection-native.js');
const { buildRunItem } = await import('../workbench/projection-runs.js');
const { buildWorkbenchDetail } = await import('../workbench/detail.js');
const { queryWorkbenchProjection } = await import('../workbench/query.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const alice = auth.writer.createPrincipal(
  { type: 'person', displayName: 'alice' },
  [{ role: 'admin', scope: { kind: 'global' } }],
  'alice',
);
const as = <T>(principal: Principal, fn: () => T): T => runWithSessionOriginator(principal, fn);

const S1 = '00000011-0000-4000-8000-000000000000';
const S2 = '00000012-0000-4000-8000-000000000000';
const S3 = '00000013-0000-4000-8000-000000000000';
const S4 = '00000014-0000-4000-8000-000000000000';

let caseDir = '';
beforeEach(() => {
  liveReads.clear();
  caseDir = mkdtempSync(path.join(root, 'case-'));
  links.setSessionLinksDirForTests(path.join(caseDir, 'links'));
  setClipsDirForTests(path.join(caseDir, 'clips'));
  startNativeSessionWatches(auth, path.join(caseDir, 'watches.json'));
});
after(() => {
  stopNativeSessionWatches();
  links.setSessionLinksDirForTests(undefined);
  setClipsDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

function getRecord(sessionId: string, executionNodeId = 'local') {
  return links.sessionLinks().store.get({ executionNodeId, sessionId });
}

function searchIds(query: string) {
  const parsed = normalizeNativeSessionSearchParams({ query });
  assert.ok(parsed.ok, query);
  const { index } = links.sessionLinks();
  assert.ok(index);
  return searchSessionLinks(index, [{ owner: 'alice' }], parsed.value);
}

test('drop --link with a GitHub PR URL auto-attaches PR without duplicating or overwriting explicit repo', () => {
  links.ensureSessionLinksRecord(
    { id: S1, executionNodeId: 'local', ownerPrincipalId: 'alice' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        repo: 'deeeed/farmslot',
        tickets: [
          {
            tracker: 'jira',
            key: 'FS-1',
            source: 'manual',
            attachedAt: '2026-12-21T00:00:00.000Z',
          },
        ],
      },
    },
  );
  const claim = { sessionId: S1, executionNodeId: 'local' };
  const prUrl = 'https://github.com/MetaMask/metamask-mobile/pull/1234';

  const first = as(alice, () =>
    drops.attributedDropPush(alice, { kind: 'link', text: prUrl, nativeSession: claim }),
  );
  assert.equal(first.nativeSession?.verified, true);
  // Second drop of same PR URL (with /files) deduplicates while keeping both dropIds.
  as(alice, () =>
    drops.attributedDropPush(alice, {
      kind: 'link',
      text: `${prUrl}/files`,
      nativeSession: claim,
    }),
  );
  // Non-PR link and plain text containing a PR URL must not auto-attach PRs.
  as(alice, () =>
    drops.attributedDropPush(alice, {
      kind: 'link',
      text: 'https://github.com/MetaMask/metamask-mobile/issues/999',
      nativeSession: claim,
    }),
  );
  as(alice, () =>
    drops.attributedDropPush(alice, {
      kind: 'text',
      text: 'See https://github.com/MetaMask/core/pull/777 for details',
      nativeSession: claim,
    }),
  );

  const rec = getRecord(S1);
  assert.ok(rec);
  assert.equal(rec.workLinks.repo, 'deeeed/farmslot', 'explicit repo preserved');
  assert.equal(rec.workLinks.tickets.length, 1, 'existing tickets preserved');
  assert.equal(rec.workLinks.dropIds.length, 4);
  assert.deepEqual(
    rec.workLinks.prs.map((p) => `${p.repo}#${p.number}`),
    ['MetaMask/metamask-mobile#1234'],
  );

  // Dismissing the auto-attached PR prevents a subsequent drop --link from re-adding it.
  const removed = applyNativeSessionLinksUpdate(
    rec,
    {
      remove: {
        prs: [{ host: 'github.com', repo: 'MetaMask/metamask-mobile', number: 1234 }],
      },
    },
    '2026-12-21T01:00:00.000Z',
  );
  assert.ok(removed.ok);
  links.saveSessionLinks({ ...rec, ...removed.value });
  as(alice, () =>
    drops.attributedDropPush(alice, { kind: 'link', text: prUrl, nativeSession: claim }),
  );
  assert.deepEqual(getRecord(S1)?.workLinks.prs, []);
});

test('chat watch --pr auto-attaches PR, creates missing record, preserves explicit repo, and deduplicates', async () => {
  liveReads.set(`local/${S2}`, {
    id: S2,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    state: 'idle',
    name: 'watcher',
  });
  await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      { sessionId: S2, watch: { kind: 'pr', pr: 'MetaMask/core#88' } },
      alice,
      { canCall: () => true },
    ),
  );
  const rec2 = getRecord(S2);
  assert.ok(rec2);
  assert.deepEqual(
    rec2.workLinks.prs.map((p) => `${p.repo}#${p.number}`),
    ['MetaMask/core#88'],
  );

  // Existing record with explicit repo + existing PR stays intact and deduplicates repeat watch.
  links.ensureSessionLinksRecord(
    { id: S3, executionNodeId: 'local', ownerPrincipalId: 'alice' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        repo: 'deeeed/farmslot',
      },
    },
  );
  liveReads.set(`local/${S3}`, {
    id: S3,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    state: 'running',
  });
  for (const prRef of ['MetaMask/core#88', 'https://github.com/MetaMask/core/pull/88']) {
    await as(alice, () =>
      nativeSessionWatchRoute(
        Methods.NATIVE_SESSION_WATCH_CREATE,
        { sessionId: S3, watch: { kind: 'pr', pr: prRef } },
        alice,
        { canCall: () => true },
      ),
    );
  }
  const rec3 = getRecord(S3);
  assert.ok(rec3);
  assert.equal(rec3.workLinks.repo, 'deeeed/farmslot');
  assert.deepEqual(
    rec3.workLinks.prs.map((p) => `${p.repo}#${p.number}`),
    ['MetaMask/core#88'],
  );
});

test('fallback order, secondaryRepos projection, workbench detail, and repo: search work across primary and secondary PR repos', () => {
  const AT = '2026-12-21T00:00:00.000Z';
  const pr = (repo: string, number: number) => ({
    host: 'github.com',
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    source: 'auto' as const,
    attachedAt: AT,
  });

  // S1: explicit repo + secondary PRs in 2 other repos.
  links.ensureSessionLinksRecord(
    { id: S1, executionNodeId: 'local', ownerPrincipalId: 'alice', name: 'explicit-multi' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        repo: 'deeeed/farmslot',
        prs: [pr('deeeed/farmslot', 10), pr('MetaMask/core', 20), pr('MetaMask/mobile', 30)],
      },
    },
  );
  // S2: cwd git repo beats sole linked PR repo.
  links.ensureSessionLinksRecord(
    { id: S2, executionNodeId: 'local', ownerPrincipalId: 'alice', name: 'cwd-beats-pr' },
    { workLinks: { ...emptyNativeSessionWorkLinks(), prs: [pr('MetaMask/core', 21)] } },
  );
  links.decorateNativeResult({
    sessions: [
      {
        id: S2,
        executionNodeId: 'local',
        ownerPrincipalId: 'alice',
        cwdGit: { repo: 'deeeed/farmslot', branch: 'feat/cwd' },
      },
    ],
  });
  // S3: sole linked PR repo beats project.
  links.ensureSessionLinksRecord(
    { id: S3, executionNodeId: 'local', ownerPrincipalId: 'alice', name: 'sole-pr-beats-proj' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        project: 'legacy-proj',
        prs: [pr('MetaMask/sole-repo', 50), pr('MetaMask/sole-repo', 51)],
      },
    },
  );
  // S4: multi-repo PRs with no explicit/cwd repo fall back to project and surface all PR repos as secondary.
  links.ensureSessionLinksRecord(
    { id: S4, executionNodeId: 'local', ownerPrincipalId: 'alice', name: 'multi-pr-proj' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        project: 'umbrella',
        prs: [pr('org/alpha', 1), pr('org/beta', 2)],
      },
    },
  );

  // Decorated native session rows carry derived primary repo and secondaryRepos.
  const d1 = links.decorateNativeSession({
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
  });
  assert.equal(d1.workLinks?.repo, 'deeeed/farmslot');
  assert.deepEqual(d1.secondaryRepos, ['MetaMask/core', 'MetaMask/mobile']);

  const d2 = links.decorateNativeSession({
    id: S2,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
  });
  assert.equal(d2.workLinks?.repo, 'deeeed/farmslot');
  assert.deepEqual(d2.secondaryRepos, ['MetaMask/core']);

  const d3 = links.decorateNativeSession({
    id: S3,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
  });
  assert.equal(d3.workLinks?.repo, 'MetaMask/sole-repo');
  assert.equal(d3.secondaryRepos, undefined);

  const d4 = links.decorateNativeSession({
    id: S4,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
  });
  assert.equal(d4.workLinks?.repo, undefined);
  assert.equal(d4.workLinks?.project, 'umbrella');
  assert.deepEqual(d4.secondaryRepos, ['org/alpha', 'org/beta']);

  // SQLite index search (FTS5 and LIKE): repo: matches primary repo, project fallback, and secondary PR repos.
  const { store } = links.sessionLinks();
  for (const fts of [true, false]) {
    const { index } = SessionLinksIndex.open(path.join(caseDir, `search-${fts}.sqlite`), { fts });
    index.rebuild(store.all());
    const run = (query: string) => {
      const parsed = normalizeNativeSessionSearchParams({ query });
      assert.ok(parsed.ok);
      return searchSessionLinks(index, [{ owner: 'alice' }], parsed.value);
    };
    const coreHits = run('repo:MetaMask/core');
    assert.deepEqual(
      coreHits.hits.map((h) => h.sessionId).sort(),
      [S1, S2],
      `secondary PR repo search fts=${fts}`,
    );
    const s1Hit = coreHits.hits.find((h) => h.sessionId === S1);
    assert.deepEqual(s1Hit?.secondaryRepos, ['MetaMask/core', 'MetaMask/mobile']);
    assert.deepEqual(
      run('repo:MetaMask/sole-repo').hits.map((h) => h.sessionId),
      [S3],
    );
    assert.deepEqual(
      run('repo:umbrella').hits.map((h) => h.sessionId),
      [S4],
    );
    assert.deepEqual(
      run('repo:org/beta').hits.map((h) => h.sessionId),
      [S4],
    );
    // Bare repo name must not false-match owner/name PRs.
    assert.deepEqual(
      run('repo:core').hits.map((h) => h.sessionId),
      [],
    );
    index.close();
  }
  assert.deepEqual(
    searchIds('repo:MetaMask/mobile').hits.map((h) => h.sessionId),
    [S1],
  );

  // Workbench projection + query + detail expose secondaryRepos and match repo: queries.
  const scope = { callerPrincipalId: 'alice', callerAuthorized: true };
  const items = [S1, S2, S3, S4].map((id) =>
    buildNativeItem(
      getRecord(id),
      undefined,
      false,
      'rev1',
      { prCiByKey: new Map(), prBranchByKey: new Map() },
      undefined,
      scope,
    ),
  );
  const snapshot = {
    revision: 'rev1',
    items,
    byKey: new Map(items.map((item) => [item.record.key, item])),
    leasesByRunId: new Map(),
    prCiByKey: new Map(),
    prBranchByKey: new Map(),
  };
  assert.deepEqual(items[0]?.record.workspace?.secondaryRepos, [
    'MetaMask/core',
    'MetaMask/mobile',
  ]);
  assert.equal(items[2]?.record.workspace?.repo, 'MetaMask/sole-repo');
  assert.equal(items[2]?.record.workspace?.secondaryRepos, undefined);
  assert.deepEqual(items[3]?.record.workspace?.secondaryRepos, ['org/alpha', 'org/beta']);

  const q = normalizeWorkbenchListParams({ query: 'repo:MetaMask/core' });
  assert.ok(q.ok);
  const listed = queryWorkbenchProjection(snapshot, q.value);
  assert.ok('rows' in listed && !listed.stale);
  assert.deepEqual(
    listed.rows.map((r) => (r.ref.entity === 'native' ? r.ref.sessionId : '')).sort(),
    [S1, S2],
  );

  const detail = buildWorkbenchDetail(items[0]!, snapshot, {
    linkRecordBySession: (node, sid) => getRecord(sid, node),
    liveSessionByKey: () => undefined,
  });
  assert.deepEqual(detail.detail.secondaryRepos, ['MetaMask/core', 'MetaMask/mobile']);
});

test('PR watch owner mismatch, idempotency retry, mismatched manual PR URL, and 4-PR run projection stay consistent', async () => {
  // 1. Existing record owned by another principal is never mutated by a PR watch.
  links.ensureSessionLinksRecord({ id: S1, executionNodeId: 'local', ownerPrincipalId: 'mallory' });
  liveReads.set(`local/${S1}`, {
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    state: 'idle',
  });
  await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      { sessionId: S1, watch: { kind: 'pr', pr: 'MetaMask/core#42' } },
      alice,
      { canCall: () => true },
    ),
  );
  assert.equal(getRecord(S1)?.ownerPrincipalId, 'mallory');
  assert.deepEqual(getRecord(S1)?.workLinks.prs, []);

  // 2. Idempotent watch retry with a different PR attaches only the original watch's PR.
  liveReads.set(`local/${S2}`, {
    id: S2,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    state: 'idle',
  });
  await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      { sessionId: S2, idempotencyKey: 'k1', watch: { kind: 'pr', pr: 'org/first#1' } },
      alice,
      { canCall: () => true },
    ),
  );
  await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      { sessionId: S2, idempotencyKey: 'k1', watch: { kind: 'pr', pr: 'org/second#2' } },
      alice,
      { canCall: () => true },
    ),
  );
  assert.deepEqual(
    getRecord(S2)?.workLinks.prs.map((p) => `${p.repo}#${p.number}`),
    ['org/first#1'],
  );

  // 3. Mismatched manual PR URL never overrides canonical link_key repo in search secondaryRepos.
  links.ensureSessionLinksRecord(
    { id: S3, executionNodeId: 'local', ownerPrincipalId: 'alice', name: 'mismatched-url' },
    {
      workLinks: {
        ...emptyNativeSessionWorkLinks(),
        repo: 'deeeed/farmslot',
        prs: [
          {
            host: 'github.com',
            repo: 'org/real',
            number: 7,
            url: 'https://github.com/org/other-url/pull/99',
            source: 'manual',
            attachedAt: '2026-12-21T00:00:00.000Z',
          },
        ],
      },
    },
  );
  const mismatchHit = searchIds('repo:org/real').hits.find((h) => h.sessionId === S3);
  assert.deepEqual(mismatchHit?.secondaryRepos, ['org/real']);

  // 4. Run projection derives secondaryRepos across all 4+ PR publications before preview truncation.
  const runItem = buildRunItem(
    {
      id: 'run-4pr',
      familyId: 'fam-1',
      lane: 'production',
      flowType: 'dev',
      status: 'monitoring',
      project: 'umbrella',
      ticketOrPr: 'TASK-1',
      slotId: null,
      branch: 'feat/multi',
      taskFile: null,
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
        {
          pr: { host: 'github.com', repo: 'org/a', number: 1 },
          publishedAt: '2026-12-21T00:00:00.000Z',
        },
        {
          pr: { host: 'github.com', repo: 'org/a', number: 2 },
          publishedAt: '2026-12-21T00:00:01.000Z',
        },
        {
          pr: { host: 'github.com', repo: 'org/a', number: 3 },
          publishedAt: '2026-12-21T00:00:02.000Z',
        },
        {
          pr: { host: 'github.com', repo: 'org/b', number: 4 },
          publishedAt: '2026-12-21T00:00:03.000Z',
        },
      ],
      createdAt: '2026-12-21T00:00:00.000Z',
      startedAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    },
    'rev1',
    {
      leasesByRunId: new Map(),
      prCiByKey: new Map(),
      slots: new Map(),
      quarantineByRunId: new Map(),
    },
    { callerPrincipalId: 'alice', callerAuthorized: true },
  );
  assert.equal(runItem.record.links.prs.length, 3);
  assert.equal(runItem.record.links.prCount, 4);
  assert.equal(runItem.record.workspace?.repo, undefined);
  assert.deepEqual(runItem.record.workspace?.secondaryRepos, ['org/a', 'org/b']);
});

test('mismatched owner stored workLinks never leak into effectiveWorkLinks or workbench projection', () => {
  links.ensureSessionLinksRecord({
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    name: 'alice-session',
  });
  links.attachAutoLinks(
    { executionNodeId: 'local', sessionId: S1 },
    {
      prs: [
        {
          host: 'github.com',
          repo: 'alice/secret',
          number: 7,
          url: 'https://github.com/alice/secret/pull/7',
          role: 'linked',
        },
        {
          host: 'github.com',
          repo: 'alice/extra',
          number: 8,
          url: 'https://github.com/alice/extra/pull/8',
          role: 'linked',
        },
      ],
    },
  );
  const stored = links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: S1 })!;
  const bobLive = {
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'bob',
    state: 'idle' as const,
  };
  assert.equal(effectiveWorkLinks(stored, bobLive), undefined);
  const bobItem = buildNativeItem(
    stored,
    {
      id: S1,
      executionNodeId: 'local',
      ownerPrincipalId: 'bob',
      state: 'idle',
      name: 'bob-session',
      runner: 'claude',
      cwd: '/tmp/bob',
      executable: '/bin/claude',
      version: '1',
      mode: 'default',
      accountMode: 'native',
      approvalMode: 'ask',
      generation: 'g-bob',
      hostPid: 1,
      nativeSessionId: 'bob-native',
      accountContextId: 'bob-ctx',
      capabilities: {
        modes: ['default'],
        approvalModes: ['ask'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: false,
        interrupt: true,
        resume: true,
        contextCompaction: false,
      },
    },
    false,
    'rev1',
    { prCiByKey: new Map(), prBranchByKey: new Map() },
    undefined,
    { callerPrincipalId: 'bob', callerAuthorized: true },
  );
  assert.equal(bobItem.record.workspace?.repo, undefined);
  assert.equal(bobItem.record.workspace?.secondaryRepos, undefined);
  assert.equal(bobItem.record.links.prCount, 0);
});

test('overflow PRs keep bounded secondaryRepos preview on list rows, exact prCount/secondaryRepoCount, and full list in detail', () => {
  links.ensureSessionLinksRecord({
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    name: 'huge-overflow',
  });
  const initialPrs = Array.from({ length: 20 }, (_, i) => ({
    host: 'github.com',
    repo: i === 0 ? 'org/primary' : `org/sec-${i}`,
    number: i + 1,
    url: `https://github.com/${i === 0 ? 'org/primary' : `org/sec-${i}`}/pull/${i + 1}`,
    role: 'linked' as const,
  }));
  const extraPrs = Array.from({ length: 5 }, (_, i) => ({
    host: 'github.com',
    repo: `org/overflow-${i + 1}`,
    number: 100 + i,
    url: `https://github.com/org/overflow-${i + 1}/pull/${100 + i}`,
    role: 'linked' as const,
  }));
  const record = links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: S1 })!;
  links.saveSessionLinks({
    ...record,
    workLinks: { ...record.workLinks, repo: 'org/primary' },
  });
  links.attachAutoLinks({ executionNodeId: 'local', sessionId: S1 }, { prs: initialPrs });
  links.attachAutoLinks({ executionNodeId: 'local', sessionId: S1 }, { prs: extraPrs });

  const decorated = links.decorateNativeSession({
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    state: 'idle',
  });
  // 19 secondary from listed + 5 from overflow = 24 secondary repos total, preview capped at 10.
  assert.equal(decorated.secondaryRepos?.length, 10);
  assert.equal(decorated.secondaryRepoCount, 24);
  assert.equal(decorated.prCount, 25);

  const stored = links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: S1 })!;
  const wbItem = buildNativeItem(
    stored,
    undefined,
    false,
    'rev1',
    { prCiByKey: new Map(), prBranchByKey: new Map() },
    undefined,
    {
      callerPrincipalId: 'alice',
      callerAuthorized: true,
    },
  );
  assert.equal(wbItem.record.workspace?.secondaryRepos?.length, 10);
  assert.equal(wbItem.record.workspace?.secondaryRepoCount, 24);
  assert.equal(wbItem.record.links.prCount, 25);

  const detailResult = buildWorkbenchDetail(
    wbItem,
    {
      revision: 'rev1',
      items: [wbItem],
      byKey: new Map([[wbItem.record.key, wbItem]]),
      leasesByRunId: new Map(),
      prCiByKey: new Map(),
      prBranchByKey: new Map(),
    },
    { linkRecordBySession: () => stored },
  );
  assert.equal(detailResult.detail.secondaryRepos?.length, 24);
  assert.ok(detailResult.detail.secondaryRepos?.includes('org/overflow-5'));

  const index = links.sessionLinks().index!;
  const q = normalizeNativeSessionSearchParams({ query: 'repo:org/overflow-5' });
  assert.ok(q.ok);
  const found = searchSessionLinks(index, [{ owner: 'alice' }], q.value);
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0]?.secondaryRepos?.length, 10);
  assert.equal(found.hits[0]?.secondaryRepoCount, 24);
});

test('PR watch create preserves existing record lifecycle state and skips no-op rewrites on duplicate watches', async () => {
  const initial = links.ensureSessionLinksRecord({
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    name: 'existing-session',
    state: 'idle',
    generation: 'gen-2',
  });
  links.saveSessionLinks({ ...initial, detectedGit: { repo: 'org/current', branch: 'main' } });
  // Pre-commit snapshot returns an older generation & stale cwdGit; existing record must NOT be overwritten.
  liveReads.set(`local/${S1}`, {
    id: S1,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    name: 'existing-session',
    state: 'idle',
    generation: 'gen-1',
    cwdGit: { repo: 'org/stale', branch: 'old' },
  });

  const first = (await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      {
        sessionId: S1,
        watch: { kind: 'pr', pr: 'deeeed/farmslot#420' },
      },
      alice,
      { canCall: () => true },
    ),
  )) as { created: boolean };
  assert.equal(first.created, true);

  const afterFirst = links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: S1 })!;
  assert.equal(afterFirst.generation, 'gen-2');
  assert.equal(afterFirst.detectedGit?.repo, 'org/current');
  assert.equal(afterFirst.workLinks.prs.length, 1);
  const revAfterFirst = links.sessionLinksRevision();
  const updatedAfterFirst = afterFirst.updatedAt;

  // Duplicate watch returns created: false and must not bump revision or updatedAt.
  const second = (await as(alice, () =>
    nativeSessionWatchRoute(
      Methods.NATIVE_SESSION_WATCH_CREATE,
      {
        sessionId: S1,
        watch: { kind: 'pr', pr: 'deeeed/farmslot#420' },
      },
      alice,
      { canCall: () => true },
    ),
  )) as { created: boolean };
  assert.equal(second.created, false);
  assert.equal(links.sessionLinksRevision(), revAfterFirst);
  assert.equal(
    links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: S1 })?.updatedAt,
    updatedAfterFirst,
  );
});

test('SessionLinksIndex version upgrade retries rebuild if interrupted before rebuild commits', () => {
  const indexFile = path.join(caseDir, 'crash-recovery.sqlite');
  const firstOpen = SessionLinksIndex.open(indexFile);
  assert.equal(firstOpen.created, true);
  // Simulate crash before rebuild() commits.
  firstOpen.index.close();

  const secondOpen = SessionLinksIndex.open(indexFile);
  assert.equal(secondOpen.created, true);
  const rec = links.ensureSessionLinksRecord({
    id: S2,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    name: 'recovered-session',
  });
  secondOpen.index.rebuild([rec]);
  secondOpen.index.close();

  const thirdOpen = SessionLinksIndex.open(indexFile);
  assert.equal(thirdOpen.created, false);
  const q = normalizeNativeSessionSearchParams({ query: 'recovered' });
  assert.ok(q.ok);
  assert.equal(searchSessionLinks(thirdOpen.index, [{ owner: 'alice' }], q.value).hits.length, 1);
  thirdOpen.index.close();
});
