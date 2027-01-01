import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type NativeSessionInfo,
  type Run,
  type RunListRow,
  runListSummaryRow,
  type WorkbenchFacet,
  type WorkbenchKindFilter,
  type WorkbenchRecord,
  workbenchRowKey,
} from '@farmslot/protocol';

import { sessionOpenTarget } from './session-open-target';
import type { CopilotCardModel } from './sessions-screen';
import {
  listedRunRecord,
  ownChatRecord,
  ownRowSearch,
  ownRowSearchLimit,
  searchesClosedRuns,
  searchListedRuns,
  searchOwnChats,
} from './workbench-own-rows';
import {
  appendWorkbenchPage,
  buildSessionListItems,
  filterWorkbenchRows,
  isWorkbenchRecordActive,
  joinWorkbenchPages,
  panesEmptyText,
  sessionRowView,
  sessionsHint,
  sessionsScope,
  type SessionsView,
  workbenchListRequest,
  type WorkbenchPage,
} from './workbench-sessions';

const uuid = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;

function record(ref: WorkbenchRecord['ref'], overrides: Partial<WorkbenchRecord> = {}) {
  const base: WorkbenchRecord = {
    key: workbenchRowKey(ref),
    ref,
    archetype: ref.entity === 'native' ? 'native-chat' : ref.entity,
    title: 'Sample',
    roles: {},
    executionCount: 1,
    links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-18T10:00:00.000Z',
    revision: 'r1',
  };
  return { ...base, ...overrides };
}

const chat = (n: number, overrides?: Partial<WorkbenchRecord>, executionNodeId = 'local') =>
  record({ entity: 'native', executionNodeId, sessionId: uuid(n) }, overrides);
const run = (runId: string, overrides?: Partial<WorkbenchRecord>) =>
  record({ entity: 'run', runId }, overrides);

const view = (
  facet: WorkbenchFacet = 'all',
  kind: WorkbenchKindFilter = 'all',
  query = '',
): SessionsView => ({ facet, kind, query });

test('each view observes only what it shows', () => {
  const scope = (...args: Parameters<typeof view>) => {
    const { closable, paneWatches, panes, pinned } = sessionsScope(view(...args));
    return { closable, paneWatches, panes, pinned };
  };
  assert.deepEqual(scope(), { closable: true, paneWatches: true, panes: false, pinned: true });
  assert.deepEqual(scope('chats'), {
    closable: true,
    paneWatches: false,
    panes: false,
    pinned: true,
  });
  assert.deepEqual(scope('runs'), {
    closable: true,
    paneWatches: false,
    panes: false,
    pinned: false,
  });
  for (const panes of [scope('tmux'), scope('all', 'terminal'), scope('tmux', 'terminal')]) {
    assert.deepEqual([panes.panes, panes.paneWatches, panes.pinned], [true, true, false]);
  }
  // Search text and a contradicting kind are the gateway's to answer, not the pane inventory's.
  assert.equal(scope('tmux', 'all', 'build').panes, false);
  assert.equal(scope('tmux', 'run').panes, false);
});

test('the list request hides closed rows unless shown, typed or never hidden there', () => {
  const query = (shown: SessionsView, showClosed = false) => {
    const request = workbenchListRequest(shown, showClosed);
    return 'params' in request ? request.params.query : request;
  };
  assert.deepEqual(workbenchListRequest(view('chats', 'native', ' lead '), false), {
    params: { facet: 'chats', kind: 'native', query: 'lead state:active', limit: 100 },
  });
  assert.equal(query(view()), 'state:active');
  assert.equal(query(view(), true), undefined);
  assert.equal(query(view('all', 'all', 'state:closed')), 'state:closed');
  // An ended run can still hold a quarantined device, which is what these facets are for.
  assert.equal(query(view('needs-you')), undefined);
  assert.equal(query(view('holding-device')), undefined);
  assert.deepEqual(query(view('all', 'all', 'pr:x kind:nope')), {
    error: 'kind: must be run, native, chat, native-chat, terminal, lead, or copilot',
  });
});

test('continuation pages join the first page they continue and nothing else', () => {
  const page = (rows: WorkbenchRecord[], nextCursor?: string, revision = 'r1'): WorkbenchPage => ({
    stale: false,
    revision,
    rows,
    nextCursor,
    total: 4,
    counts: { all: 4, 'needs-you': 0, runs: 4, chats: 0, tmux: 0, 'holding-device': 0 },
    generatedAt: '2026-12-18T10:00:00.000Z',
  });
  const first = page([run('a'), run('b')], 'c1');
  const opened = joinWorkbenchPages('q', first, undefined);
  assert.equal(opened.nextCursor, 'c1');
  const more = appendWorkbenchPage(opened, page([run('b'), run('c')], 'c2'));
  const joined = joinWorkbenchPages('q', first, more);
  assert.deepEqual(
    joined.rows.map((row) => row.key),
    ['run:a', 'run:b', 'run:c'],
  );
  assert.equal(joined.nextCursor, 'c2');
  const moved = joinWorkbenchPages('q', page([run('z')], 'c9', 'r2'), more);
  assert.deepEqual([moved.rows.map((row) => row.key), moved.nextCursor], [['run:z'], 'c9']);
  assert.equal(joinWorkbenchPages('other', first, more).rows.length, 2);
});

test('global filters hide rows of other projects and machines, never unknown or foreign ones', () => {
  const rows = [
    chat(1, { title: 'gateway chat' }),
    chat(2, { title: 'other machine' }, 'mini'),
    run('mine', { workspace: { project: 'farm' } }),
    run('theirs', { workspace: { project: 'elsewhere' } }),
    run('on-mini', {
      current: { transport: 'tmux', executionNodeId: 'mini', state: 'active' },
    }),
    chat(3, { foreignRedacted: true }, 'mini'),
  ];
  const keys = (projects: string[], machines: string[]) =>
    filterWorkbenchRows(rows, { projects, machines }, 'macwork').map((row) => rows.indexOf(row));
  assert.deepEqual(keys([], []), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(keys(['farm'], []), [0, 1, 2, 4, 5]);
  assert.deepEqual(keys([], ['macwork']), [0, 2, 3, 5]);
  assert.deepEqual(keys([], ['mini']), [1, 2, 3, 4, 5]);
});

test('rows open on their own screens; a tmux session opens as its panes', () => {
  assert.deepEqual(sessionOpenTarget(run('r1')), {
    href: { pathname: '/run/[id]', params: { id: 'r1' } },
  });
  assert.deepEqual(sessionOpenTarget(chat(1, {}, 'mini')), {
    href: { pathname: '/native', params: { sessionId: uuid(1), executionNodeId: 'mini' } },
  });
  assert.deepEqual(sessionOpenTarget(chat(1, { roles: { copilot: true } })), {
    href: '/(tabs)/copilot',
  });
  assert.deepEqual(
    sessionOpenTarget(
      record({ entity: 'terminal', executionNodeId: 'mini', tmuxSession: 'build' }),
    ),
    { paneSessionKey: 'mini::build' },
  );
  assert.equal(sessionOpenTarget(run('r1', { foreignRedacted: true })), null);
});

test('a tmux row that names its pane opens that terminal in one tap and counts its panes', () => {
  const tmux = record(
    { entity: 'terminal', executionNodeId: 'mini', tmuxSession: 'build' },
    {
      executionCount: 3,
      current: {
        transport: 'tmux',
        executionNodeId: 'mini',
        tmuxSession: 'build',
        tmuxTarget: 'build:1.2',
        tmuxWindow: '1',
        tmuxPane: '2',
        state: 'active',
      },
    },
  );
  const ref = { nodeId: 'mini', session: 'build', target: 'build:1.2', window: '1', pane: '2' };
  assert.deepEqual(sessionOpenTarget(tmux), {
    href: {
      pathname: '/terminal/worker',
      params: { ...ref, workerRef: encodeURIComponent(JSON.stringify(ref)), title: 'build' },
    },
  });
  assert.deepEqual(sessionRowView(tmux).chips, ['3 panes']);
  assert.deepEqual(sessionRowView({ ...tmux, executionCount: 1 }).chips, []);
});

test('a row says its state, place, attention and links, and a foreign one only its leases', () => {
  const lease = {
    claimId: 'device:pixel',
    label: 'Pixel',
    role: 'waiter' as const,
    position: 2,
    manual: false,
    since: '2026-12-18T10:00:00.000Z',
  };
  const waiting = run('r1', {
    workspace: { slotId: 'mini-ff-1', project: 'farm', branch: 'feat/x' },
    attention: { direct: { reason: 'manual-hold-contended', since: '' }, descendantCount: 1 },
    roles: { lead: { childCount: 2, descendantAttention: 1 } },
    links: {
      prs: [{ repo: 'o/r', number: 7, ci: 'fail' }],
      prCount: 2,
      ticketCount: 1,
      runCount: 0,
      dropCount: 28,
    },
    leases: [lease],
    layers: {
      passive: { failingChecks: 1 },
      task: { completedSteps: 3, totalSteps: 8, observedAt: '' },
      run: { runId: 'r1', status: 'monitoring' },
    },
  });
  assert.deepEqual(sessionRowView(waiting), {
    state: 'monitoring',
    tone: 'warn',
    context: 'mini-ff-1 · farm · feat/x',
    attention: 'manual hold contended',
    chips: [
      '2 children · 1 need you',
      '3/8 steps',
      'o/r#7 fail',
      '+1 PRs',
      '1 ticket',
      '28 drops',
      'waits #2 for Pixel',
    ],
  });
  assert.equal(sessionRowView(chat(1)).state, 'closed');
  assert.deepEqual(sessionRowView({ ...waiting, foreignRedacted: true }), {
    state: '',
    tone: 'muted',
    context: '',
    attention: '',
    chips: ['waits #2 for Pixel'],
  });
});

function nativeChat(n: number, overrides: Partial<NativeSessionInfo>): NativeSessionInfo {
  return {
    id: uuid(n),
    generation: 'g',
    hostPid: 1,
    ownerPrincipalId: 'me',
    executionNodeId: 'local',
    runner: 'claude',
    cwd: '/tmp',
    executable: '/bin/claude',
    version: '1',
    mode: 'default',
    accountMode: 'native',
    approvalMode: 'ask',
    state: 'idle',
    nativeSessionId: 'n',
    accountContextId: 'a',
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
    ...overrides,
  };
}

test("a refused principal's own chats become rows with their parent, links and waiting state", () => {
  const session = nativeChat(2, {
    executionNodeId: 'mini',
    state: 'waiting',
    pendingRequestSince: '2026-12-18T10:00:00.000Z',
    hierarchy: { parentSessionId: uuid(1) },
    workLinks: { repo: 'o/r', prs: [], tickets: [], runIds: [], dropIds: ['d'] },
  });
  const row = ownChatRecord(session);
  assert.equal(row.key, `native:mini/${uuid(2)}`);
  assert.equal(row.parentKey, `native:local/${uuid(1)}`);
  assert.equal(row.title, 'claude · Default model');
  assert.deepEqual(sessionRowView(row), {
    state: 'idle',
    tone: 'warn',
    context: 'mini · o/r',
    attention: 'pending request',
    chips: ['1 drop'],
  });
  assert.equal(ownChatRecord({ ...session, state: 'closing' }).current?.state, 'closed');
  const observableWork = {
    id: 'a'.repeat(32),
    title: 'Lane task',
    state: 'running' as const,
    verifiedPass: false,
    updatedAt: 1_797_900_000_000,
  };
  assert.deepEqual(
    sessionRowView(ownChatRecord({ ...session, observableWork })).work,
    observableWork,
  );
  assert.equal(
    ownChatRecord({ ...session, state: 'running', pendingRequestSince: undefined }).attention
      .direct,
    undefined,
  );
  // Transient `waiting` during queued-message handoff or `idle` with queuedCount > 0 never triggers Needs you.
  const submitting = ownChatRecord({
    ...session,
    state: 'waiting',
    pendingRequestSince: undefined,
    queuedCount: 1,
    queuedInputSince: '2026-12-18T10:01:00.000Z',
  });
  assert.equal(submitting.attention.direct, undefined);
  assert.equal(submitting.current?.state, 'active');
  assert.equal(sessionRowView(submitting).attention, '');
  assert.equal(sessionRowView(submitting).tone, 'running');

  const idleQueued = ownChatRecord({
    ...session,
    state: 'idle',
    pendingRequestSince: undefined,
    queuedCount: 2,
    queuedInputSince: '2026-12-18T10:02:00.000Z',
  });
  assert.equal(idleQueued.attention.direct, undefined);
  assert.equal(idleQueued.current?.state, 'active');
  assert.equal(sessionRowView(idleQueued).attention, '');
  assert.equal(sessionRowView(idleQueued).tone, 'running');
});

const listed: RunListRow = {
  id: 'r1',
  familyId: 'r1',
  lane: 'production',
  flowType: 'fix-bug',
  status: 'human-gating',
  project: 'demo',
  ticketOrPr: 'TASK-1',
  slotId: 'mini-1',
  branch: 'fix/x',
  taskFile: null,
  steps: [],
  decisions: [
    {
      id: 'd1',
      type: 'review_posting',
      title: '',
      description: '',
      actions: [],
      createdAt: '2026-12-18T09:00:00.000Z',
    },
  ],
  metrics: { nudgeCount: 0, runner: null, model: null },
  origin: {
    executionNodeId: 'local',
    sessionId: uuid(1),
    sessionGeneration: 'g',
    principalId: 'me',
    verifiedAt: '2026-12-18T09:00:00.000Z',
  },
  createdAt: '2026-12-18T08:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
};

test("an operator's own rows are searched by the workbench's rules", () => {
  const runs: RunListRow[] = [
    listed,
    { ...listed, id: 'r2', status: 'done', ticketOrPr: 'TASK-2' },
    { ...listed, id: 'r3', ticketOrPr: 'SECRET-3', createdByPrincipalId: 'bob' },
  ];
  const chats: NativeSessionInfo[] = [
    nativeChat(1, { name: 'Deploy chat', openingPromptSnippet: 'Plan the rollback today' }),
    nativeChat(2, { name: 'Old deploy', state: 'closed' }),
  ];
  const find = (query: string, showClosed = false) => {
    const search = ownRowSearch(query, showClosed);
    if (!search) return null;
    return [...searchListedRuns(runs, 'me', search), ...searchOwnChats(chats, search)].map(
      ({ key }) => key,
    );
  };
  const [c1, c2] = [`native:local/${uuid(1)}`, `native:local/${uuid(2)}`];
  assert.deepEqual(find(''), ['run:r1', 'run:r3', c1]);
  assert.deepEqual(find('', true), ['run:r1', 'run:r2', 'run:r3', c1, c2]);
  // A typed state beats the toggle, both ways.
  assert.deepEqual(find('state:closed'), ['run:r2', c2]);
  assert.deepEqual(find('state:active', true), ['run:r1', 'run:r3', c1]);
  assert.deepEqual(find('ticket:TASK-1'), ['run:r1']);
  assert.deepEqual(find('kind:chat deploy', true), [c1, c2]);
  assert.deepEqual(find('run:r2 state:closed'), ['run:r2']);
  assert.deepEqual(find('prompt:"rollback plan"', true), [c1]);
  assert.deepEqual(
    [
      '',
      'state:closed',
      'state:closed kind:run',
      'state:closed kind:chat',
      'state:closed prompt:x',
      'state:closed lease:any',
    ].map((raw) => searchesClosedRuns(ownRowSearch(raw, false))),
    [false, true, true, false, false, false],
  );
  // Another principal's run never answers for what its row leaves out.
  assert.deepEqual(find('SECRET-3'), []);
  assert.deepEqual(find('branch:fix/x'), ['run:r1']);
  assert.equal(find('kind:nonsense'), null);
  assert.equal(ownRowSearchLimit(ownRowSearch('deploy', false)), '');
  assert.match(ownRowSearchLimit(ownRowSearch('lease:any', false)), /access to the workbench/);
});

test("an operator's run row says what run.list says and nests under the chat that started it", () => {
  const row = listedRunRecord(listed, 'me');
  assert.deepEqual(
    [row.key, row.title, row.parentKey, row.attention.direct?.since],
    ['run:r1', 'TASK-1', `native:local/${uuid(1)}`, '2026-12-18T09:00:00.000Z'],
  );
  assert.equal(sessionRowView(row).context, 'mini-1 · demo · fix/x');
  assert.deepEqual(sessionOpenTarget(row), {
    href: { pathname: '/run/[id]', params: { id: 'r1' } },
  });
  const ended = listedRunRecord({ ...listed, status: 'done', decisions: [], slotId: null }, 'me');
  assert.equal(ended.attention.direct, undefined);

  // run.list names everyone's runs; Sessions keeps the projection's redaction.
  const foreign = listedRunRecord({ ...listed, createdByPrincipalId: 'bob' }, 'me');
  assert.equal(foreign.foreignRedacted, true);
  assert.equal(sessionOpenTarget(foreign), null);
  assert.doesNotMatch(JSON.stringify(foreign), /TASK-1|fix\/x|mini-1|demo/);
});

test('the list puts details first, then pins, then grouped rows and the next page', () => {
  const card: CopilotCardModel = {
    title: 'Co-Pilot',
    statusLine: '',
    modelLine: '',
    statusLabel: 'running',
    statusTone: 'ok',
    active: true,
  };
  const lead = chat(1);
  const sessions = {
    rows: [run('r1', { parentKey: lead.key, workspace: { repo: 'o/r' } }), lead],
    group: 'hierarchy' as const,
    hint: '',
    waitingCount: 1,
    hasMore: true,
  };
  const build = (parts: Partial<Parameters<typeof buildSessionListItems>[0]>) =>
    buildSessionListItems({
      inspecting: false,
      orchestratorWatchItems: [],
      watchEntries: [],
      workerRows: [],
      ...parts,
    }).map((item) =>
      item.type === 'session'
        ? `${item.record.key}@${item.depth}`
        : item.type === 'session-group'
          ? item.label
          : item.type,
    );
  const watchEntries = [
    {
      id: 'w',
      live: false,
      ref: { nodeId: 'mini', session: 'dev', target: '%1' },
      item: {
        id: 'w',
        nodeId: 'mini',
        target: '%1',
        pinnedAt: 1,
        ref: { nodeId: 'mini', session: 'dev', target: '%1' },
      },
    },
  ];
  assert.deepEqual(build({ copilotCard: card, inspecting: true, sessions, watchEntries }), [
    'inspector',
    'copilot-pinned',
    'watch-header',
    'watch-entry',
    'sessions-header',
    `${lead.key}@0`,
    'run:r1@1',
    'sessions-more',
  ]);
  assert.deepEqual(build({ sessions: { ...sessions, group: 'project', hasMore: false } }), [
    'sessions-header',
    'o/r',
    'run:r1@0',
    'Unassigned',
    `${lead.key}@0`,
  ]);
  assert.deepEqual(build({}), []);
});

test('collapsible Repo and PR / Work groups fold children and compute active/total/attention counts', () => {
  const activeRun = run('r1', {
    workspace: { repo: 'o/r', branch: 'feat/a' },
    current: { transport: 'tmux', executionNodeId: 'local', state: 'active' },
    attention: { direct: { reason: 'gate', since: '' }, descendantCount: 0 },
    links: {
      prs: [{ repo: 'o/r', number: 10 }],
      prCount: 1,
      ticketCount: 0,
      runCount: 0,
      dropCount: 0,
    },
  });
  const closedChat = chat(1, {
    workspace: { repo: 'o/r', branch: 'feat/a' },
    current: { transport: 'native', executionNodeId: 'local', state: 'closed' },
  });
  const idleChat = chat(2, {
    workspace: { repo: 'o/other' },
    current: { transport: 'native', executionNodeId: 'local', state: 'idle' },
  });

  assert.equal(isWorkbenchRecordActive(activeRun), true);
  assert.equal(isWorkbenchRecordActive(idleChat), true);
  assert.equal(isWorkbenchRecordActive(closedChat), false);
  assert.equal(
    isWorkbenchRecordActive(
      record(
        { entity: 'terminal', executionNodeId: 'local', tmuxSession: 'shell' },
        { current: { transport: 'tmux', executionNodeId: 'local', state: 'idle' } },
      ),
    ),
    false,
  );
  assert.equal(
    isWorkbenchRecordActive(
      record(
        { entity: 'terminal', executionNodeId: 'local', tmuxSession: 'agent' },
        { current: { transport: 'tmux', executionNodeId: 'local', state: 'active' } },
      ),
    ),
    true,
  );
  assert.equal(isWorkbenchRecordActive({ ...activeRun, foreignRedacted: true }), false);

  const expandedRepo = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [activeRun, closedChat, idleChat],
      group: 'project',
      hint: '',
      waitingCount: 1,
      hasMore: false,
    },
  });
  const repoHeader = expandedRepo.find(
    (item) => item.type === 'session-group' && item.key === 'repo:o/r',
  );
  assert.ok(repoHeader && repoHeader.type === 'session-group');
  assert.equal(repoHeader.count, 2);
  assert.equal(repoHeader.activeCount, 1);
  assert.equal(repoHeader.attentionCount, 1);
  assert.equal(repoHeader.collapsed, false);

  const collapsedRepo = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [activeRun, closedChat, idleChat],
      group: 'project',
      hint: '',
      waitingCount: 1,
      hasMore: false,
      collapsedGroups: new Set(['repo:o/r']),
    },
  });
  const foldedHeader = collapsedRepo.find(
    (item) => item.type === 'session-group' && item.key === 'repo:o/r',
  );
  assert.ok(foldedHeader && foldedHeader.type === 'session-group');
  assert.equal(foldedHeader.collapsed, true);
  assert.deepEqual(
    collapsedRepo.filter((item) => item.type === 'session').map((item) => item.record.key),
    [idleChat.key],
  );

  // PR / Work bucket also collapses cleanly
  const collapsedWork = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [activeRun, idleChat],
      group: 'work',
      hint: '',
      waitingCount: 1,
      hasMore: false,
      collapsedGroups: new Set(['pr:o/r#10']),
    },
  });
  assert.deepEqual(
    collapsedWork.filter((item) => item.type === 'session').map((item) => item.record.key),
    [idleChat.key],
  );
});

test('collapsible Tree parents fold descendants, Flat sets compact rows, and idle-shells pill emits for panes', () => {
  const lead = chat(1, {
    current: { transport: 'native', executionNodeId: 'local', state: 'active' },
  });
  const child = run('r1', {
    parentKey: lead.key,
    current: { transport: 'tmux', executionNodeId: 'local', state: 'active' },
    attention: { direct: { reason: 'decision', since: '' }, descendantCount: 0 },
  });
  const grandchild = run('r2', {
    parentKey: child.key,
    current: { transport: 'tmux', executionNodeId: 'local', state: 'closed' },
  });

  const expandedTree = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [lead, child, grandchild],
      group: 'hierarchy',
      hint: '',
      waitingCount: 1,
      hasMore: false,
    },
  });
  const expandedSessions = expandedTree.filter((item) => item.type === 'session');
  assert.equal(expandedSessions.length, 3);
  assert.equal(expandedSessions[0]?.childCount, 2);
  assert.equal(expandedSessions[0]?.activeChildCount, 1);
  assert.equal(expandedSessions[0]?.attentionChildCount, 1);
  assert.equal(expandedSessions[0]?.collapsed, false);
  assert.equal(expandedSessions[0]?.compact, false);

  const collapsedTree = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [lead, child, grandchild],
      group: 'hierarchy',
      hint: '',
      waitingCount: 1,
      hasMore: false,
      collapsedParents: new Set([lead.key]),
    },
  });
  const collapsedSessions = collapsedTree.filter((item) => item.type === 'session');
  assert.deepEqual(
    collapsedSessions.map((item) => item.record.key),
    [lead.key],
  );
  assert.equal(collapsedSessions[0]?.collapsed, true);
  assert.equal(collapsedSessions[0]?.childCount, 2);

  const flatItems = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [lead, child],
      group: 'flat',
      hint: '',
      waitingCount: 1,
      hasMore: false,
    },
  });
  const flatSessions = flatItems.filter((item) => item.type === 'session');
  assert.equal(flatSessions.length, 2);
  assert.equal(
    flatSessions.every((item) => item.compact),
    true,
  );

  const paneItems = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    idleShells: { hiddenCount: 3, hiding: true },
    workerRows: [],
  });
  assert.deepEqual(paneItems, [{ type: 'idle-shells-toggle', hiddenCount: 3, hiding: true }]);
});

test('an empty list says why', () => {
  const hint = (overrides: Partial<Parameters<typeof sessionsHint>[0]>) =>
    sessionsHint({
      facet: 'all',
      query: '',
      loading: false,
      loadedCount: 0,
      shownCount: 0,
      ...overrides,
    });
  assert.equal(hint({ loadedCount: 3, shownCount: 1 }), 'Tap a session to open it.');
  assert.equal(hint({ loading: true }), 'Reading sessions…');
  assert.match(hint({ loadedCount: 3 }), /filters hide every session/);
  assert.equal(hint({ query: 'x' }), 'No session matches this search.');
  assert.equal(hint({ facet: 'needs-you' }), 'Nothing needs you.');
  const panes = { connected: true, totalNodeCount: 1, filteredNodeCount: 0 };
  assert.match(panesEmptyText({ ...panes, workerFilter: 'adhoc' }), /current filters/);
  assert.equal(panesEmptyText({ ...panes, connected: false, workerFilter: 'all' }), '');
});

test('Repo view keeps unique single-row counts for multi-repo sessions and passes groupMode for PR stack badges', () => {
  const multi = chat(1, {
    workspace: { repo: 'deeeed/farmslot', secondaryRepos: ['MetaMask/core'] },
    current: { transport: 'native', executionNodeId: 'local', state: 'active' },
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
  });
  const solePr = chat(2, {
    current: { transport: 'native', executionNodeId: 'local', state: 'idle' },
    links: {
      prs: [{ repo: 'MetaMask/core', number: 99 }],
      prCount: 1,
      ticketCount: 0,
      runCount: 0,
      dropCount: 0,
    },
  });
  const repoItems = buildSessionListItems({
    inspecting: false,
    orchestratorWatchItems: [],
    watchEntries: [],
    workerRows: [],
    sessions: {
      rows: [multi, multi, solePr],
      group: 'project',
      hint: '',
      waitingCount: 0,
      hasMore: false,
    },
  });
  const groups = repoItems.filter((item) => item.type === 'session-group');
  assert.deepEqual(
    groups.map((g) => [g.label, g.count, g.activeCount]),
    [
      ['deeeed/farmslot', 1, 1],
      ['MetaMask/core', 1, 1],
    ],
  );
  assert.equal(repoItems.filter((item) => item.type === 'session').length, 2);
  assert.deepEqual(sessionRowView(multi, 'project').secondaryReposBadge, {
    label: '+1 repo',
    accessibilityLabel: '+1 repo: deeeed/farmslot, MetaMask/core',
  });
  assert.equal(sessionRowView(multi, 'project').prStackBadge, undefined);
  assert.deepEqual(sessionRowView(multi, 'work').prStackBadge, {
    label: '+1 PR',
    accessibilityLabel: 'PRs (2): deeeed/farmslot#10, MetaMask/core#20',
  });
  assert.equal(sessionRowView(solePr, 'work').prStackBadge, undefined);

  // Own-chat fallback preserves overflow secondaryRepos for grouping and repo: search.
  const overflowChat = nativeChat(9, {
    name: 'overflow-chat',
    workLinks: {
      project: 'umbrella',
      prs: [
        {
          host: 'github.com',
          repo: 'org/a',
          number: 1,
          url: 'https://github.com/org/a/pull/1',
          source: 'auto',
          attachedAt: '2026-12-21T00:00:00.000Z',
        },
      ],
      tickets: [],
      runIds: [],
      dropIds: [],
    },
    secondaryRepos: ['org/a', 'org/overflow'],
  });
  const overflowRow = ownChatRecord(overflowChat);
  assert.equal(overflowRow.workspace?.repo, undefined);
  assert.deepEqual(overflowRow.workspace?.secondaryRepos, ['org/a', 'org/overflow']);
  const foundOverflow = searchOwnChats([overflowChat], ownRowSearch('repo:org/overflow', true)!);
  assert.equal(foundOverflow.length, 1);

  // Summary run fallback (`run.list({ view: 'summary' })`) preserves PR identities, badges, and repo: search.
  const fullRun: Run = {
    id: 'run-summary-multi',
    familyId: 'fam-summary',
    lane: 'production',
    flowType: 'dev',
    project: 'umbrella',
    ticketOrPr: 'TASK-1',
    slotId: null,
    branch: 'feat/multi',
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
      {
        pr: { host: 'github.com', repo: 'org/a', number: 1 },
        publishedAt: '2026-12-21T00:00:00.000Z',
      },
      {
        pr: { host: 'github.com', repo: 'org/b', number: 2 },
        publishedAt: '2026-12-21T00:00:01.000Z',
      },
      {
        pr: { host: 'github.com', repo: 'org/c', number: 3 },
        publishedAt: '2026-12-21T00:00:02.000Z',
      },
      {
        pr: { host: 'github.com', repo: 'org/d', number: 4 },
        publishedAt: '2026-12-21T00:00:03.000Z',
      },
    ],
    createdAt: '2026-12-21T00:00:00.000Z',
    startedAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  };
  const summaryRun = runListSummaryRow(fullRun);
  const summaryRecord = listedRunRecord(summaryRun, null);
  assert.equal(summaryRecord.links.prCount, 4);
  assert.deepEqual(summaryRecord.workspace?.secondaryRepos, ['org/a', 'org/b', 'org/c', 'org/d']);
  const foundSummary = searchListedRuns([summaryRun], null, ownRowSearch('repo:org/d', true)!);
  assert.equal(foundSummary.length, 1);

  // In PR / Work mode, suppress the redundant `+1 PRs` preview-overflow chip when `+3 PRs` stack badge is shown.
  const workView = sessionRowView(summaryRecord, 'work');
  assert.equal(workView.prStackBadge?.label, '+3 PRs');
  assert.equal(workView.chips.includes('+1 PRs'), false);
  const repoView = sessionRowView(summaryRecord, 'project');
  assert.equal(repoView.prStackBadge, undefined);
  assert.equal(repoView.chips.includes('+1 PRs'), true);
});
