import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSessionControlPlaneView,
  type DropItem,
  dropKindBadge,
  normalizeNativeSessionSearchParams,
  parseNativeSessionSearchQuery,
  parseSessionWorkLinkInput,
  resolveSessionWorkLinkDrops,
  SESSION_GROUP_FIELD,
  SESSION_SEARCH_FIELD,
  type SessionControlPlaneSession,
  type SessionTreeNode,
  sessionWorkLinkChipLabels,
  sessionWorkLinkItems,
} from '../src/index.js';
import {
  companionRouteFromViewRoute,
  resolveSharedViewLink,
  validViewRoute,
  viewRouteFromCompanionLink,
} from '../src/surfaces/view-links.js';

const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const AT = '2026-12-18T00:00:00.000Z';
const session = (
  n: number,
  state: SessionControlPlaneSession['state'],
  extra: Partial<SessionControlPlaneSession> = {},
): SessionControlPlaneSession => ({
  id: id(n),
  executionNodeId: 'local',
  state,
  name: `s${n}`,
  ...extra,
});
const child = (
  n: number,
  parent: number,
  state: SessionControlPlaneSession['state'],
  extra: Partial<SessionControlPlaneSession> = {},
) => session(n, state, { ...extra, hierarchy: { parentSessionId: id(parent) } });
/** Indented `name(status total/active/attention)` lines, plus `<-parent` when promoted. */
const shape = (nodes: SessionTreeNode<SessionControlPlaneSession>[]): string[] =>
  nodes.flatMap((node) => [
    `${'  '.repeat(node.depth)}${node.session.name}(${node.rollup.status} ${node.rollup.total}/${node.rollup.active}/${node.rollup.attention})${node.promotedFrom ? ` <-${node.promotedFrom.slice(-36, -28)}` : ''}`,
    ...shape(node.children),
  ]);

test('hierarchy nests children and rolls status and attention up to each parent', () => {
  const sessions = [
    session(1, 'idle'),
    child(2, 1, 'running'),
    child(3, 1, 'waiting', { pendingRequestSince: AT }),
    child(4, 3, 'idle'),
    session(5, 'idle', { pendingRequestSince: AT }),
  ];
  const view = buildSessionControlPlaneView(sessions);
  assert.equal(view.mode, 'hierarchy');
  assert.equal(view.label, 'Tree');
  assert.deepEqual(shape(view.groups[0]?.nodes ?? []), [
    's1(attention 4/4/1)',
    '  s2(running 1/1/0)',
    '  s3(attention 2/2/1)',
    '    s4(idle 1/1/0)',
    's5(attention 1/1/1)',
  ]);
  assert.deepEqual(view.groups[0]?.rollup, {
    total: 5,
    active: 5,
    running: 1,
    attention: 2,
    status: 'attention',
  });
  // Deterministic: input order never changes the view.
  assert.deepEqual(buildSessionControlPlaneView([...sessions].reverse()), view);
});

test('a closed or absent parent promotes children to the nearest live ancestor or root', () => {
  const view = buildSessionControlPlaneView([
    session(1, 'idle'),
    child(2, 1, 'closed'),
    child(3, 2, 'running'),
    child(4, 9, 'idle'),
    child(5, 6, 'idle'),
    child(6, 5, 'idle'),
  ]);
  assert.deepEqual(shape(view.groups[0]?.nodes ?? []), [
    's1(running 3/2/0)',
    // Closed s2 stays listed under s1; its running child moves up to live grandparent s1.
    '  s2(closed 1/0/0)',
    '  s3(running 1/1/0) <-00000002',
    // Parent s9 is not in the list at all, so s4 is rooted, not hidden.
    's4(idle 1/1/0) <-00000009',
    // A parent cycle roots the first session in order; nothing disappears.
    's5(idle 2/2/0) <-00000006',
    '  s6(idle 1/1/0)',
  ]);
  const visible = (nodes: SessionTreeNode<SessionControlPlaneSession>[]): number =>
    nodes.reduce((sum, node) => sum + 1 + visible(node.children), 0);
  assert.equal(visible(view.groups[0]?.nodes ?? []), 6);
});

test('repo, PR / work, and flat groupings bucket every session exactly once', () => {
  const pr = (repo: string, number: number) => ({
    host: 'github.com',
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    source: 'auto' as const,
    attachedAt: AT,
  });
  const links = (extra: Partial<NonNullable<SessionControlPlaneSession['workLinks']>>) => ({
    prs: [],
    tickets: [],
    runIds: [],
    dropIds: [],
    ...extra,
  });
  const sessions = [
    session(1, 'idle', { workLinks: links({ repo: 'deeeed/farmslot', prs: [pr('o/r', 9)] }) }),
    child(2, 1, 'waiting', { pendingRequestSince: AT }),
    session(3, 'idle', {
      workLinks: links({
        project: 'audiolab',
        tickets: [{ tracker: 'jira', key: 'AB-1', source: 'manual', attachedAt: AT }],
      }),
    }),
    session(4, 'closed', { workLinks: links({ branch: 'feat/x' }) }),
  ];
  const groups = (mode: 'project' | 'work' | 'flat') =>
    buildSessionControlPlaneView(sessions, mode).groups.map((group) => [
      group.label,
      group.nodes.map((node) => node.session.name).join(','),
      group.rollup.status,
    ]);
  assert.deepEqual(groups('project'), [
    ['audiolab', 's3', 'idle'],
    ['deeeed/farmslot', 's1', 'idle'],
    ['No repo', 's2,s4', 'attention'],
  ]);
  assert.deepEqual(groups('work'), [
    ['feat/x', 's4', 'closed'],
    ['o/r#9', 's1', 'idle'],
    ['AB-1', 's3', 'idle'],
    ['No linked work', 's2', 'attention'],
  ]);
  assert.deepEqual(groups('flat'), [['Flat', 's1,s2,s3,s4', 'attention']]);
  assert.equal(buildSessionControlPlaneView(sessions, 'work').label, 'PR / Work');
  assert.equal(buildSessionControlPlaneView(sessions, 'project').label, 'Repo');
});

test('sessionGroup and sessionQuery omit defaults and round-trip Desktop to Companion and back', () => {
  const params = new URLSearchParams();
  SESSION_GROUP_FIELD.write(params, 'hierarchy');
  SESSION_SEARCH_FIELD.write(params, '');
  assert.equal(params.toString(), '');
  assert.equal(SESSION_GROUP_FIELD.read(params), 'hierarchy');
  SESSION_GROUP_FIELD.write(params, 'work');
  SESSION_SEARCH_FIELD.write(params, 'repo:deeeed/farmslot state:active');
  const route = `#sessions?${params}`;
  assert.equal(
    route,
    '#sessions?sessionGroup=work&sessionQuery=repo%3Adeeeed%2Ffarmslot+state%3Aactive',
  );
  assert.ok(validViewRoute(route));
  assert.equal(SESSION_GROUP_FIELD.read(new URLSearchParams('sessionGroup=bogus')), 'hierarchy');
  // Companion's workers tab receives the same grouping and query.
  assert.equal(
    companionRouteFromViewRoute(route),
    '/(tabs)/workers?sessionGroup=work&sessionQuery=repo%3Adeeeed%2Ffarmslot+state%3Aactive',
  );
  // Companion's Workers share link returns both fields to Desktop.
  const shared = resolveSharedViewLink(
    { companion: { pathname: '/workers', params: Object.fromEntries(params) } },
    undefined,
    'farmslot',
  );
  assert.equal(shared.status, 'available');
  if (shared.status !== 'available') return;
  assert.equal(viewRouteFromCompanionLink(shared.url), `#terminal?facet=all&${params}`);
});

test('search queries split free text from typed qualifiers into canonical link identities', () => {
  const parsed = parseNativeSessionSearchQuery(
    'flaky Repo:Deeeed/Farmslot pr:deeeed/farmslot#3027 ticket:jira:mm-7 branch:"feat/x" parent:ABCD state:closed run:r-1 artifact:d-1 prompt:"fix checkout" http://x',
  );
  assert.deepEqual(parsed, {
    ok: true,
    value: {
      text: ['flaky', 'http://x'],
      repo: 'deeeed/farmslot',
      pr: { repo: 'deeeed/farmslot', number: 3027 },
      ticket: 'jira:MM-7',
      branch: 'feat/x',
      parent: 'abcd',
      state: 'closed',
      run: 'r-1',
      artifact: 'd-1',
      prompt: 'fix checkout',
    },
  });
  // A URL keeps its host; shorthand stays host-agnostic.
  assert.deepEqual(parseNativeSessionSearchQuery('pr:https://GitHub.com/o/r/pull/12 ticket:ab-1'), {
    ok: true,
    value: { text: [], pr: { host: 'github.com', repo: 'o/r', number: 12 }, ticket: 'AB-1' },
  });
  assert.deepEqual(parseNativeSessionSearchQuery('pr:#12'), {
    ok: true,
    value: { text: [], pr: { number: 12 } },
  });
  // A checkout without an origin remote is searched by its folder name.
  for (const [query, repo] of [
    ['repo:scratch', 'scratch'],
    ['repo:"My Project"', 'my project'],
    ['repo:Café', 'café'],
    ['repo:group/sub/app', 'group/sub/app'],
  ] as const)
    assert.deepEqual(parseNativeSessionSearchQuery(query), { ok: true, value: { text: [], repo } });
  for (const [query, error] of [
    ['state:open', /state: must be active or closed/],
    ['repo:no!pe', /name or owner\/name/],
    ['pr:abc', /pr: must be/],
    ['parent:xyz!', /parent:/],
    ['pr:1 pr:2', /only once/],
    ['branch:', /needs a value/],
    ['prompt:--', /prompt: needs a word/],
  ] as const) {
    const result = parseNativeSessionSearchQuery(query);
    assert.ok(!result.ok && error.test(result.error), query);
  }
  assert.deepEqual(normalizeNativeSessionSearchParams({ query: 'x' }), {
    ok: true,
    value: { query: { text: ['x'] }, limit: 20 },
  });
  for (const bad of [
    { query: 'x', limit: 0 },
    { query: 'x', limit: null },
    { query: 'x', limit: Number.NaN },
    { query: 'x', limit: '5' },
    { query: 'x', limit: 101 },
    { q: 'x' },
    { query: 1 },
  ])
    assert.equal(normalizeNativeSessionSearchParams(bad).ok, false, JSON.stringify(bad));
});

test('work-link input and items are one model for every client', () => {
  const add = (raw: string, options?: Parameters<typeof parseSessionWorkLinkInput>[1]) => {
    const parsed = parseSessionWorkLinkInput(raw, options);
    return parsed.ok ? JSON.stringify(parsed.add) : 'error';
  };
  assert.equal(
    add('https://github.com/deeeed/farmslot/pull/3042'),
    '{"prs":[{"host":"github.com","repo":"deeeed/farmslot","number":3042,"url":"https://github.com/deeeed/farmslot/pull/3042"}]}',
  );
  assert.equal(
    add('#7', { defaultRepo: 'a/b' }),
    '{"prs":[{"host":"github.com","repo":"a/b","number":7,"url":"https://github.com/a/b/pull/7"}]}',
  );
  assert.equal(add('MANUAL-250'), '{"tickets":[{"tracker":"jira","key":"MANUAL-250"}]}');
  assert.equal(add('linear:eng-9'), '{"tickets":[{"tracker":"linear","key":"ENG-9"}]}');
  assert.equal(
    add('ABC-1 https://jira.example/browse/ABC-1', { kind: 'ticket' }),
    '{"tickets":[{"tracker":"jira","key":"ABC-1","url":"https://jira.example/browse/ABC-1"}]}',
  );
  assert.equal(add('run-42', { kind: 'run' }), '{"runIds":["run-42"]}');
  assert.equal(add('artifact:drop-9'), '{"dropIds":["drop-9"]}');
  assert.equal(add('#7'), 'error');
  assert.equal(add(''), 'error');
  assert.equal(add('ABC-1 extra words', { kind: 'ticket' }), 'error');
  const items = sessionWorkLinkItems({
    prs: [
      {
        host: 'github.com',
        repo: 'a/b',
        number: 3,
        url: 'https://github.com/a/b/pull/3',
        source: 'auto',
        attachedAt: AT,
      },
    ],
    tickets: [{ tracker: 'jira', key: 'ABC-1', source: 'manual', attachedAt: AT }],
    runIds: ['run-1'],
    dropIds: ['drop-1'],
  });
  assert.deepEqual(
    items.map((item) => [
      item.kind,
      item.label,
      item.auto,
      item.url ?? null,
      JSON.stringify(item.remove),
    ]),
    [
      [
        'pr',
        'a/b#3',
        true,
        'https://github.com/a/b/pull/3',
        '{"prs":[{"host":"github.com","repo":"a/b","number":3}]}',
      ],
      ['ticket', 'ABC-1', false, null, '{"tickets":[{"tracker":"jira","key":"ABC-1"}]}'],
      ['run', 'run run-1', false, null, '{"runIds":["run-1"]}'],
      ['drop', 'drop drop-1', false, null, '{"dropIds":["drop-1"]}'],
    ],
  );
});

const NO_LINKS = { prs: [], tickets: [], runIds: [], dropIds: [] };
const hex = (n: number) => n.toString(16).padStart(8, '0') + 'ffffffff';

test('card chips fold every drop into one count chip and keep other links', () => {
  assert.deepEqual(sessionWorkLinkChipLabels(undefined), []);
  assert.deepEqual(sessionWorkLinkChipLabels({ ...NO_LINKS, runIds: ['run-1'] }), ['run run-1']);
  assert.deepEqual(sessionWorkLinkChipLabels({ ...NO_LINKS, dropIds: [hex(1)] }), ['1 drop']);
  const many = Array.from({ length: 28 }, (_, i) => hex(i));
  assert.deepEqual(
    sessionWorkLinkChipLabels({
      ...NO_LINKS,
      tickets: [{ tracker: 'jira', key: 'ABC-1', source: 'manual', attachedAt: AT }],
      dropIds: many,
    }),
    ['28 drops', 'ABC-1'],
  );
});

test('drop rows resolve label, kind badge and age, falling back to slug then short id', () => {
  const base = { principalId: 'p', text: '', createdAt: '2026-12-18T00:00:00.000Z' };
  const drops: DropItem[] = [
    {
      ...base,
      id: hex(1),
      kind: 'artifact',
      label: ' Farm board ',
      updatedAt: '2026-12-18T09:00:00.000Z',
      artifact: { contentType: 'text/html', byteLength: 1, sha256: 'x', path: '/p' },
    },
    { ...base, id: hex(2), kind: 'link', slug: 'pr-body' },
    { ...base, id: hex(3), kind: 'text', slug: 'by-slug', label: 'Linked by slug' },
  ];
  const items = sessionWorkLinkItems({
    ...NO_LINKS,
    runIds: ['run-1'],
    dropIds: [hex(1), hex(2), 'by-slug', hex(9)],
  });
  const now = Date.parse('2026-12-18T12:00:00.000Z');
  const rows = resolveSessionWorkLinkDrops(items, drops, now);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.id, row.label, row.badge ?? null, row.age ?? null]),
    [
      ['run', 'run-1', 'run run-1', null, null],
      ['drop', hex(1), 'Farm board', 'HTML', '3h ago'],
      ['drop', hex(2), 'pr-body', 'LINK', '12h ago'],
      ['drop', 'by-slug', 'Linked by slug', 'TEXT', '12h ago'],
      ['drop', hex(9), `drop ${hex(9).slice(0, 8)}`, null, null],
    ],
  );
  // Removal still targets the linked id, whatever label the row shows.
  assert.deepEqual(rows[1]?.remove, { dropIds: [hex(1)] });
  assert.deepEqual(resolveSessionWorkLinkDrops(items, undefined, now), items);
  assert.equal(
    dropKindBadge({
      kind: 'artifact',
      artifact: { contentType: 'image/png', byteLength: 1, sha256: 'x', path: '/p' },
    }),
    'IMG',
  );
});
