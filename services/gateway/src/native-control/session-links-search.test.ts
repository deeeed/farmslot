import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  emptyNativeSessionWorkLinks,
  type NativeSessionSearchHit,
  type NativeSessionSearchState,
  type NativeSessionWorkLinks,
  normalizeNativeSessionSearchParams,
  type Principal,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'session-search-'));
// Ownership comes from a real credential store, so search runs the ADR-051 owner resolution.
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
});
const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const links = await import('./session-links.js');
const drops = await import('./session-drop-push.js');
const { SessionLinksIndex } = await import('./session-links-store.js');
const { searchNativeSessions, searchSessionLinks } = await import('./session-links-search.js');
const { setClipsDirForTests } = await import('../methods/clip.js');
const { testController } = await import('../copilot-runtime/test-helpers.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const person = (id: string) =>
  auth.writer.createPrincipal({ type: 'person', displayName: id }, [], id);
const alice = person('alice');
const mallory = person('mallory');
const admin = auth.writer.createPrincipal(
  { type: 'person', displayName: 'root' },
  [{ role: 'admin', scope: { kind: 'global' } }],
  'root',
);
// Retirement needs a surviving admin credential.
auth.writer.issueCredential(admin.id, 'Fixture admin');
const issueNode = (machine: string, owner: string) => {
  const node = auth.writer.createPrincipal(
    { type: 'node', displayName: machine, machine, nativeOwnerPrincipalId: owner },
    [],
    machine,
  );
  auth.writer.issueCredential(node.id, machine);
};
// `gone` was retired and its id reused by a replacement identity, which a node now names as owner.
// The original identity's sessions remain in the index under the same id.
person('gone');
auth.writer.retirePrincipals(['gone']);
auth.writer.createPrincipal({ type: 'person', displayName: 'reused' }, [], 'gone', {
  reuseRetiredId: true,
});
issueNode('gone-node', 'gone');
issueNode('alice-node', 'alice');

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const AT = '2026-12-18T00:00:00.000Z';
function save(
  n: number,
  owner: string,
  fields: {
    title?: string;
    parent?: number;
    lane?: string;
    snippet?: string;
    links?: Partial<NativeSessionWorkLinks>;
    state?: NativeSessionSearchState;
    node?: string;
  },
): void {
  links.saveSessionLinks({
    version: 1,
    sessionId: uuid(n),
    executionNodeId: fields.node ?? 'local',
    ownerPrincipalId: owner,
    ...(fields.parent || fields.lane
      ? {
          hierarchy: {
            parentSessionId: uuid(fields.parent ?? 99),
            laneLabel: fields.lane ?? 'review lane',
          },
        }
      : {}),
    workLinks: { ...emptyNativeSessionWorkLinks(), ...fields.links },
    dismissedAutoLinks: [],
    autoOverflow: emptyNativeSessionWorkLinks(),
    ...(fields.title ? { title: fields.title } : {}),
    ...(fields.snippet ? { openingPromptSnippet: fields.snippet } : {}),
    ...(fields.state ? { state: fields.state } : {}),
    updatedAt: `2026-12-18T00:00:${String(n % 60).padStart(2, '0')}.000Z`,
  });
}
const pr = (repo: string, number: number) => ({
  host: 'github.com',
  repo,
  number,
  url: `https://github.com/${repo}/pull/${number}`,
  source: 'auto' as const,
  attachedAt: AT,
});

function seed(): void {
  save(1, 'alice', {
    title: 'Co-Pilot planning',
    snippet: 'Plan the flaky checkout fix',
    links: { repo: 'deeeed/farmslot', branch: 'feat/search', prs: [pr('deeeed/farmslot', 3027)] },
  });
  save(2, 'alice', {
    title: 'Lane two',
    parent: 1,
    links: {
      tickets: [{ tracker: 'jira', key: 'MM-7', source: 'manual', attachedAt: AT }],
      runIds: ['run-abc'],
      dropIds: ['drop-xyz'],
    },
  });
  // Mallory's sessions match every query Alice runs; none may ever reach Alice's results.
  for (const n of [3, 4, 5])
    save(n, 'mallory', {
      title: 'Co-Pilot planning flaky',
      parent: 1,
      links: {
        repo: 'deeeed/farmslot',
        branch: 'feat/search',
        prs: [pr('deeeed/farmslot', 3027)],
        tickets: [{ tracker: 'jira', key: 'MM-7', source: 'manual', attachedAt: AT }],
        runIds: ['run-abc'],
        dropIds: ['drop-xyz'],
      },
    });
}

const as = <T>(principal: Principal, run: () => T): T => runWithSessionOriginator(principal, run);
const search = (principal: Principal, query: string, limit?: number) =>
  as(principal, () => searchNativeSessions({ query, ...(limit ? { limit } : {}) }, principal));
const ids = (hits: NativeSessionSearchHit[]) =>
  hits.map((hit) => Number(hit.sessionId.slice(0, 8)));

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(root, 'case-'));
  links.setSessionLinksDirForTests(dir);
  seed();
});
after(() => {
  links.setSessionLinksDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

test('free text and qualifiers match the same sessions with FTS5 and with the LIKE fallback', () => {
  const { store } = links.sessionLinks();
  const cases: Array<[string, number[], string[]]> = [
    // Opening prompts are searched only through prompt:, never by default free text.
    ['flaky', [], []],
    ['co-pilot plan', [1], ['title']],
    ['prompt:flaky', [1], ['prompt']],
    ['prompt:"fix flaky"', [1], ['prompt']],
    ['prompt:"flaky missing"', [], []],
    ['prompt:co-pilot', [], []],
    ['planning prompt:checkout', [1], ['title', 'prompt']],
    ['planning prompt:lane', [], []],
    ['checkout prompt:flaky', [], []],
    ['3027', [1], ['link']],
    ['repo:deeeed/farmslot', [1], ['repo']],
    ['pr:3027', [1], ['pr']],
    ['pr:deeeed/farmslot#3027', [1], ['pr']],
    ['pr:other/repo#3027', [], []],
    ['pr:https://github.com/deeeed/farmslot/pull/3027', [1], ['pr']],
    // Same owner/name#number on another Git host is a different PR.
    ['pr:https://git.example.com/deeeed/farmslot/pull/3027', [], []],
    ['ticket:MM-7', [2], ['ticket']],
    ['ticket:jira:mm-7', [2], ['ticket']],
    ['branch:feat/search', [1], ['branch']],
    ['run:run-abc', [2], ['run']],
    ['artifact:drop-xyz', [2], ['artifact']],
    [`parent:${uuid(1).slice(0, 8)}`, [2], ['parent']],
    ['lane parent:00000001', [2], ['title', 'laneLabel', 'parent']],
    ['', [2, 1], []],
  ];
  for (const fts of [true, false]) {
    const file = path.join(dir, `parity-${fts}.sqlite`);
    const { index } = SessionLinksIndex.open(file, { fts });
    index.rebuild(store.all());
    for (const [query, expected, reasons] of cases) {
      const parsed = normalizeNativeSessionSearchParams({ query });
      assert.ok(parsed.ok, query);
      const result = searchSessionLinks(index, [{ owner: 'alice' }], parsed.value);
      assert.deepEqual(ids(result.hits), expected, `${query} fts=${index.ftsEnabled}`);
      if (expected.length) assert.deepEqual(result.hits[0]?.matchReasons, reasons, query);
    }
    index.close();
  }
});

test('title then lane matches rank before other fields, and the limit keeps them, on both engines', () => {
  const branch = (name: string) => ({ links: { branch: name } });
  // Later rows are newer, so recency alone would put the branch and prompt rows first.
  save(20, 'alice', { title: 'Lead' });
  save(21, 'alice', { title: 'lead-review' });
  save(22, 'alice', { title: 'farm lead notes' });
  save(23, 'alice', { title: 'worker', lane: 'lead lane' });
  for (const n of [24, 25, 26])
    save(n, 'alice', { title: `adr08${n}`, ...branch(`lead/lead/${n}`) });
  for (const n of [27, 28]) save(n, 'alice', { title: `audiolab-${n}`, snippet: 'ask the lead' });
  save(29, 'alice', { title: 'lead', state: 'closed' });
  save(40, 'alice', { title: 'Équipe' });
  save(41, 'alice', { title: 'équipe notes' });
  save(42, 'alice', { title: 'パス' });
  save(43, 'alice', { title: 'バス' });
  const { store } = links.sessionLinks();
  for (const fts of [true, false]) {
    const { index } = SessionLinksIndex.open(path.join(dir, `rank-${fts}.sqlite`), { fts });
    index.rebuild(store.all());
    const run = (query: string, limit: number) => {
      const parsed = normalizeNativeSessionSearchParams({ query, limit });
      assert.ok(parsed.ok);
      return ids(searchSessionLinks(index, [{ owner: 'alice' }], parsed.value).hits);
    };
    const ranked = run('lead', 100);
    assert.deepEqual(ranked.slice(0, 2).sort(), [20, 29], `exact titles fts=${fts}`);
    assert.deepEqual(ranked.slice(2, 5), [21, 22, 23], `prefix, title, lane fts=${fts}`);
    assert.deepEqual(ranked.slice(5).sort(), [24, 25, 26], `branch only fts=${fts}`);
    assert.deepEqual(run('lead', 5).length, 5);
    assert.ok(run('lead', 5).every((n) => [20, 21, 22, 23, 29].includes(n)));
    assert.deepEqual(run('lead state:closed', 100), [29]);
    assert.deepEqual(run('prompt:lead', 100), [28, 27]);
    // Accented and upper-case titles rank by the clients' folding, before the limit is applied.
    for (const query of ['équipe', 'EQUIPE']) assert.deepEqual(run(query, 1), [40], query);
    assert.deepEqual(run('équipe', 2), [40, 41]);
    // Japanese marks separate words, so a newer bus never stands in for a path.
    assert.deepEqual(run('パス', 100), [42]);
    index.close();
  }
});

test('state: reads the bucket recorded from routed results, never a host', () => {
  const { index } = links.sessionLinks();
  assert.ok(index);
  const run = (query: string) => {
    const parsed = normalizeNativeSessionSearchParams({ query });
    assert.ok(parsed.ok);
    return searchSessionLinks(index, [{ owner: 'alice' }], parsed.value).hits.map((hit) => [
      Number(hit.sessionId.slice(0, 8)),
      hit.state,
    ]);
  };
  // Never observed: neither bucket.
  assert.deepEqual(run('state:active'), []);
  // A list result passing through the native route records each owned row's bucket once.
  links.decorateNativeResult({
    sessions: [
      { id: uuid(1), executionNodeId: 'local', ownerPrincipalId: 'alice', state: 'closed' },
      { id: uuid(2), executionNodeId: 'local', ownerPrincipalId: 'alice', state: 'waiting' },
      // Session 3 is Mallory's: a row naming the wrong owner never writes her record.
      { id: uuid(3), executionNodeId: 'local', ownerPrincipalId: 'alice', state: 'running' },
    ],
  });
  assert.deepEqual(run('state:active'), [[2, 'active']]);
  // Observing a state never reorders results: session 1 stays below the newer session 2.
  assert.deepEqual(run(''), [
    [2, 'active'],
    [1, 'closed'],
  ]);
  assert.deepEqual(run('state:closed'), [[1, 'closed']]);
  assert.equal(
    links.sessionLinks().store.get({ executionNodeId: 'local', sessionId: uuid(3) })?.state,
    undefined,
  );
});

test('failed sessions count as closed, so hidden ones never use up the limit of a live match', () => {
  // Records written before this bucket change hold `active`; one list read corrects them.
  for (let n = 10; n < 40; n++) save(n, 'alice', { title: 'lead failed', state: 'active' });
  save(9, 'alice', { title: 'lead', state: 'active' });
  links.decorateNativeResult({
    sessions: Array.from({ length: 30 }, (_, i) => ({
      id: uuid(i + 10),
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      state: 'failed',
    })),
  });
  const { index } = links.sessionLinks();
  assert.ok(index);
  const run = (query: string) => {
    const parsed = normalizeNativeSessionSearchParams({ query, limit: 30 });
    assert.ok(parsed.ok);
    return ids(searchSessionLinks(index, [{ owner: 'alice' }], parsed.value).hits);
  };
  assert.deepEqual(run('state:active'), [9]);
  assert.equal(run('lead state:closed').length, 30);
});

test('ADR-051: results are scoped to the caller before ranking and the limit', async () => {
  // Mallory's three sessions rank above Alice's on every term; Alice still gets only her own.
  const mine = await search(alice, 'prompt:flaky co-pilot', 1);
  assert.deepEqual(ids(mine.hits), [1]);
  assert.equal(mine.truncated, false);
  for (const query of ['repo:deeeed/farmslot', 'ticket:MM-7', 'run:run-abc', 'parent:00000001'])
    assert.ok(
      ids((await search(alice, query)).hits).every((n) => n <= 2),
      `alice ${query}`,
    );
  const theirs = await search(mallory, 'flaky', 2);
  assert.equal(theirs.hits.length, 2);
  assert.ok(ids(theirs.hits).every((n) => [3, 4, 5].includes(n)));
  assert.equal(theirs.truncated, true);
  assert.throws(() => search(alice, 'state:open'), /state: must be active or closed/);
});

test('200-session searches, state: included, are sub-second and never touch a .journal', async () => {
  for (let n = 10; n < 210; n++)
    save(n, n % 2 ? 'alice' : 'mallory', {
      title: `Session ${n}`,
      snippet: `opening prompt ${n} about flaky checkout`,
      links: { repo: 'deeeed/farmslot', prs: [pr('deeeed/farmslot', 4000 + n)] },
      state: n % 4 === 1 ? 'active' : 'closed',
    });
  // Session 13 is recorded active, but its runner is gone and its journal sits on disk. Search
  // answers `state:` from the index, so nothing reconciles that runner or appends to its journal.
  mkdirSync(path.join(dir, 'native-sessions'));
  for (const name of ['a.journal', path.join('records', 'b.journal')])
    writeFileSync(path.join(dir, name), 'not json');
  const journal = path.join(dir, 'native-sessions', `${uuid(13)}.journal`);
  writeFileSync(journal, '{"type":"session.started"}\n');
  const opened: string[] = [];
  const original = {
    readFileSync: fs.readFileSync,
    openSync: fs.openSync,
    open: fs.open,
    writeFileSync: fs.writeFileSync,
    appendFileSync: fs.appendFileSync,
    renameSync: fs.renameSync,
  };
  const spy =
    <F extends (...args: never[]) => unknown>(fn: F) =>
    (...args: Parameters<F>) => {
      opened.push(String(args[0]));
      return fn(...args);
    };
  Object.assign(fs, {
    readFileSync: spy(original.readFileSync),
    openSync: spy(original.openSync),
    open: spy(original.open),
    writeFileSync: spy(original.writeFileSync),
    appendFileSync: spy(original.appendFileSync),
    renameSync: spy(original.renameSync),
  });
  syncBuiltinESMExports();
  links.setSessionLinksDirForTests(dir);
  try {
    const queries = [
      'prompt:"flaky checkout"',
      'pr:4011',
      'repo:deeeed/farmslot session',
      'state:active session',
      'state:closed prompt:checkout',
    ];
    for (const query of queries) {
      const result = await search(alice, query, 100);
      assert.ok(result.hits.length > 0, query);
      assert.ok(
        result.hits.every(
          (hit) =>
            Number(hit.sessionId.slice(0, 8)) % 2 === 1 || Number(hit.sessionId.slice(0, 8)) <= 2,
        ),
      );
      assert.equal(typeof result.elapsedMs, 'number');
      assert.ok(result.elapsedMs < 1000, `${query} took ${result.elapsedMs} ms`);
    }
    const active = await search(alice, 'state:active', 100);
    assert.ok(active.hits.some((hit) => hit.sessionId === uuid(13)));
    assert.ok(active.hits.every((hit) => hit.state === 'active'));
    // Search read or wrote no record file either, only the credential store and SQLite.
    assert.deepEqual(
      opened.filter((file) => file.startsWith(dir)),
      [],
    );
    // Loading the store inside the window proves the spy sees the module's own reads.
    assert.equal(links.sessionLinks().store.all().length, 205);
  } finally {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  }
  assert.ok(opened.some((file) => file.endsWith(`${uuid(1)}@local.json`)));
  assert.deepEqual(
    opened.filter((file) => file.endsWith('.journal')),
    [],
  );
  assert.equal(readFileSync(journal, 'utf8'), '{"type":"session.started"}\n');
});

test('ADR-051: an admin search never scopes rows of a retired or reused owner id', async () => {
  for (const [n, owner, node] of [
    [30, 'gone', 'local'],
    [31, 'gone', 'gone-node'],
    [32, 'alice', 'alice-node'],
  ] as const)
    save(n, owner, { title: 'retained session', node });
  const previous = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  // The local owner setting still names the reused id, as it would after an unnoticed rotation.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'gone';
  try {
    // Only the disconnected node issued to an original identity stays in scope.
    assert.deepEqual(ids((await search(admin, 'retained')).hits), [32]);
  } finally {
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previous;
  }
});

test('controller-to-index: a fresh Co-Pilot session gets the work and stop closes it', async () => {
  setClipsDirForTests(path.join(dir, 'clips'));
  const home = mkdtempSync(path.join(root, 'copilot-'));
  const { controller } = testController({ home, checkout: process.cwd(), owner: () => 'alice' });
  let stopped = false;
  try {
    const started = await controller.start({ runner: 'cursor', model: 'test-model' });
    const sessionId = started.session.nativeSession?.sessionId;
    assert.ok(sessionId);
    const pushed = as(alice, () =>
      drops.attributedDropPush(alice, {
        text: 'from Co-Pilot',
        nativeSession: { sessionId, executionNodeId: 'local' },
      }),
    );
    assert.equal(pushed.nativeSession?.verified, true);
    const found = (query: string) =>
      search(alice, `${query} artifact:${pushed.drop.id}`).hits.map((hit) => [
        hit.sessionId,
        hit.state,
        hit.updatedAt,
      ]);
    const [[, , updatedAt]] = found('state:active');
    assert.deepEqual(found('state:active'), [[sessionId, 'active', updatedAt]]);
    // The confirmed stop records the close; recording it keeps the session's search order.
    await controller.stop({ reason: 'test-complete' });
    stopped = true;
    assert.deepEqual(found('state:active'), []);
    assert.deepEqual(found('state:closed'), [[sessionId, 'closed', updatedAt]]);
  } finally {
    if (!stopped) await controller.stop({ reason: 'test-complete' });
    setClipsDirForTests(undefined);
  }
});
