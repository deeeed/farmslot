import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSessionControlPlaneView,
  emptyNativeSessionWorkLinks,
  type NativeSessionSearchMatchReason,
  searchSessions,
  type SessionControlPlaneSession,
  sessionSearchAnswer,
  type SessionSearchCandidate,
  sessionSearchRequest,
  type SessionTreeNode,
} from '../src/index.js';

const AT = '2026-12-18T00:00:00.000Z';
type Row = SessionSearchCandidate & SessionControlPlaneSession;
const row = (id: string, name: string, extra: Partial<Row> = {}): Row => ({
  id,
  executionNodeId: 'local',
  state: 'idle',
  name,
  ...extra,
});
const closedRow = (id: string, name: string) => row(id, name, { state: 'closed' });
const branch = (name: string) => ({ ...emptyNativeSessionWorkLinks(), branch: name });
const answerFor = (
  request: string,
  ids: readonly string[],
  matchReasons: NativeSessionSearchMatchReason[] = ['title'],
) =>
  sessionSearchAnswer(request, {
    hits: ids.map((sessionId) => ({
      sessionId,
      executionNodeId: 'local',
      updatedAt: AT,
      matchReasons,
    })),
  });

const active = [row('a1', 'adr080-lane', { workLinks: branch('feat/lead-x') }), row('a2', 'lead')];
const closed = [closedRow('c1', 'lead-old'), closedRow('c2', 'lead')];
const everyHit = ['c1', 'c2', 'a1', 'a2'];
const ids = (query: string, showClosed: boolean, request: string, hits = everyHit) =>
  searchSessions({
    active,
    closed,
    showClosed,
    query,
    answer: answerFor(request, hits),
  }).sessions.map((session) => session.id);

test('hidden closed sessions stay hidden during search unless state:closed is typed', () => {
  // The gateway answer names closed sessions too; only the two open ones are listed.
  assert.deepEqual(ids('lead', false, 'lead state:active'), ['a2', 'a1']);
  assert.deepEqual(ids('lead', true, 'lead'), ['c2', 'a2', 'c1', 'a1']);
  assert.deepEqual(ids('lead state:closed', false, 'lead state:closed'), ['c2', 'c1']);
  // The listed state settles state: when the gateway's last observation is older.
  assert.deepEqual(ids('state:active', true, 'state:active'), ['a1', 'a2']);
  // Show closed hides failed sessions too, so state: treats them the same way.
  const failed = [row('f1', 'lead-failed', { state: 'failed' })];
  const withFailed = (query: string) =>
    searchSessions({
      active,
      closed: failed,
      showClosed: true,
      query,
      answer: answerFor(query, ['f1', 'a2']),
    }).sessions.map((session) => session.id);
  assert.deepEqual(withFailed('state:active'), ['a2']);
  assert.deepEqual(withFailed('state:closed'), ['f1']);
  assert.deepEqual(ids('  ', false, ''), ['a1', 'a2']);
  assert.deepEqual(ids('  ', true, ''), ['a1', 'a2', 'c1', 'c2']);
});

test('the request leaves hidden closed sessions out at the source and keeps a typed state:', () => {
  assert.equal(sessionSearchRequest(' lead ', false), 'lead state:active');
  assert.equal(sessionSearchRequest('lead', true), 'lead');
  assert.equal(sessionSearchRequest('lead state:closed', false), 'lead state:closed');
  assert.equal(sessionSearchRequest('lead STATE:active', false), 'lead STATE:active');
  assert.equal(sessionSearchRequest('state:clo', false), 'state:clo');
  assert.equal(sessionSearchRequest('  ', false), '');
});

test('an answer to another query or Show closed setting is ignored; local text still matches', () => {
  // `pr:7` matches nothing locally, so any row here would come from a stale answer.
  assert.deepEqual(ids('pr:7', false, 'pr:8 state:active'), []);
  assert.deepEqual(ids('pr:7', false, 'pr:7'), []);
  assert.deepEqual(ids('pr:7', false, 'pr:7 state:active'), ['c1', 'c2', 'a1', 'a2'].slice(2));
  const local = (query: string) =>
    searchSessions({ active, closed, showClosed: false, query, answer: null }).sessions.map(
      (session) => session.id,
    );
  assert.deepEqual(local('lead'), ['a2', 'a1']);
  // Transport aliases match ordinary chat rows on every client.
  assert.deepEqual(local('farmslot chat'), ['a1', 'a2']);
  assert.deepEqual(local('old'), []);
});

test('title and lane matches outrank other fields whatever order the gateway returned', () => {
  const rows = [
    row('cwd', 'audiolab', { cwd: '/w/lead' }),
    row('lane', 'worker', { hierarchy: { parentSessionId: 'x', laneLabel: 'lead lane' } }),
    row('inner', 'farm lead notes'),
    row('prefix', 'lead-review'),
    row('exact', 'Lead'),
    row('branch-2', 'zeta', { workLinks: branch('lead/two') }),
    row('branch-1', 'alpha', { workLinks: branch('lead/one') }),
  ];
  const { sessions, ranked } = searchSessions({
    active: rows,
    closed: [],
    showClosed: false,
    query: 'lead',
    answer: answerFor('lead state:active', ['branch-2', 'branch-1', 'exact', 'inner']),
  });
  assert.equal(ranked, true);
  // Same tier: gateway order first, then rows only local text found.
  assert.deepEqual(
    sessions.map((session) => session.id),
    ['exact', 'prefix', 'inner', 'lane', 'branch-2', 'branch-1', 'cwd'],
  );
});

test('case and accents never change which title ranks first', () => {
  const rows = [row('prefix', 'equipe notes'), row('exact', 'Équipe'), row('nfd', 'E\u0301quipe')];
  for (const query of ['équipe', 'EQUIPE', 'e\u0301quipe'])
    assert.deepEqual(
      searchSessions({ active: rows, closed: [], showClosed: true, query, answer: null })
        .sessions.map((session) => session.id)
        .at(-1),
      'prefix',
      query,
    );
});

test('marks that tell words apart outside Latin script are not folded away', () => {
  const rows = [row('path', 'パス'), row('bus', 'バス')];
  for (const query of ['パス', 'パス'.normalize('NFD')])
    assert.deepEqual(
      searchSessions({
        active: rows,
        closed: [],
        showClosed: true,
        query,
        answer: answerFor(query, ['path']),
      }).sessions.map((session) => session.id),
      ['path'],
    );
});

test('a cue names the field a title does not show', () => {
  const links = {
    ...emptyNativeSessionWorkLinks(),
    repo: 'o/lead-repo',
    branch: 'feat/x',
    prs: [
      { host: 'github.com', repo: 'o/r', number: 12, url: 'u', source: 'auto', attachedAt: AT },
    ],
    tickets: [{ tracker: 'jira', key: 'MM-7', source: 'manual', attachedAt: AT }],
  } satisfies Row['workLinks'];
  const target = row('t', 'Planning', {
    workLinks: links,
    cwd: '/w/audio',
    hierarchy: { parentSessionId: 'x', laneLabel: 'review lane' },
  });
  const cue = (query: string, reasons: NativeSessionSearchMatchReason[] = ['text']) =>
    searchSessions({
      active: [target],
      closed: [],
      showClosed: true,
      query,
      answer: answerFor(query, ['t'], reasons),
    }).cues.get('local/t');
  assert.equal(cue('planning'), undefined);
  assert.equal(cue('review'), 'Matched lane review lane');
  assert.equal(cue('feat/x'), 'Matched branch feat/x');
  assert.equal(cue('lead-repo'), 'Matched repo o/lead-repo');
  assert.equal(cue('planning audio'), 'Matched folder /w/audio');
  assert.equal(cue('pr:12'), 'Matched PR o/r#12');
  assert.equal(cue('ticket:mm-7'), 'Matched ticket jira:MM-7');
  assert.equal(cue('parent:abcd'), 'Matched parent abcd');
  assert.equal(cue('prompt:checkout'), 'Matched opening prompt');
  // A link past the projected cap is known only to the gateway.
  assert.equal(cue('4999', ['link']), 'Matched linked work');
  assert.equal(cue('pr:4999'), 'Matched linked PR');
  assert.equal(cue('state:active'), undefined);
});

test('ranked views keep best matches first through nesting and grouping', () => {
  const child = row('child', 'lead', { hierarchy: { parentSessionId: 'parent' } });
  const ranked = [
    child,
    row('mid', 'lead-mid', { workLinks: { ...emptyNativeSessionWorkLinks(), repo: 'z/z' } }),
    row('low', 'a-low', { workLinks: { ...emptyNativeSessionWorkLinks(), repo: 'a/a' } }),
    row('parent', 'aa-parent'),
  ];
  const walk = (nodes: readonly SessionTreeNode<Row>[]): string[] =>
    nodes.flatMap((node) => [`${node.depth}${node.session.id}`, ...walk(node.children)]);
  const order = (mode: 'hierarchy' | 'project' | 'flat', keep: boolean) =>
    buildSessionControlPlaneView(ranked, mode, keep).groups.flatMap((group) => walk(group.nodes));
  // The weakly matched parent rises with the exact match nested beneath it.
  assert.deepEqual(order('hierarchy', true), ['0parent', '1child', '0mid', '0low']);
  assert.deepEqual(order('flat', true), ['0child', '0mid', '0low', '0parent']);
  assert.deepEqual(order('project', true), ['0child', '0parent', '0mid', '0low']);
  // Without a search the name order is unchanged.
  assert.deepEqual(order('flat', false), ['0low', '0parent', '0child', '0mid']);
  assert.deepEqual(order('project', false), ['0low', '0mid', '0parent', '0child']);
});
