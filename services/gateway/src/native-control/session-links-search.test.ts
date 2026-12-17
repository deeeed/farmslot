import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  emptyNativeSessionWorkLinks,
  type NativeSessionSearchHit,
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
const { SessionLinksIndex } = await import('./session-links-store.js');
const { searchNativeSessions, searchSessionLinks } = await import('./session-links-search.js');

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const person = (id: string) =>
  auth.writer.createPrincipal({ type: 'person', displayName: id }, [], id);
const alice = person('alice');
const mallory = person('mallory');

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const AT = '2026-12-18T00:00:00.000Z';
function save(
  n: number,
  owner: string,
  fields: {
    title?: string;
    parent?: number;
    snippet?: string;
    links?: Partial<NativeSessionWorkLinks>;
  },
): void {
  links.saveSessionLinks({
    version: 1,
    sessionId: uuid(n),
    executionNodeId: 'local',
    ownerPrincipalId: owner,
    ...(fields.parent
      ? { hierarchy: { parentSessionId: uuid(fields.parent), laneLabel: 'review lane' } }
      : {}),
    workLinks: { ...emptyNativeSessionWorkLinks(), ...fields.links },
    dismissedAutoLinks: [],
    autoOverflow: emptyNativeSessionWorkLinks(),
    ...(fields.title ? { title: fields.title } : {}),
    ...(fields.snippet ? { openingPromptSnippet: fields.snippet } : {}),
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
  as(principal, () =>
    searchNativeSessions({ query, ...(limit ? { limit } : {}) }, principal, () => {}),
  );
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
    ['flaky', [1], ['openingPrompt']],
    ['co-pilot plan', [1], ['title', 'openingPrompt']],
    ['3027', [1], ['link']],
    ['repo:deeeed/farmslot', [1], ['repo']],
    ['pr:3027', [1], ['pr']],
    ['pr:deeeed/farmslot#3027', [1], ['pr']],
    ['pr:other/repo#3027', [], []],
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

test('state: joins live host state; an unavailable node matches neither bucket', () => {
  const { index } = links.sessionLinks();
  assert.ok(index);
  const run = (query: string, unavailableNodes: string[] = []) => {
    const parsed = normalizeNativeSessionSearchParams({ query });
    assert.ok(parsed.ok);
    const live = { active: new Set([`local/${uuid(2)}`]), unavailableNodes };
    return searchSessionLinks(index, [{ owner: 'alice' }], parsed.value, live).hits;
  };
  assert.deepEqual(
    run('state:active').map((hit) => [Number(hit.sessionId.slice(0, 8)), hit.state]),
    [[2, 'active']],
  );
  assert.deepEqual(
    run('state:closed').map((hit) => [Number(hit.sessionId.slice(0, 8)), hit.state]),
    [[1, 'closed']],
  );
  assert.deepEqual(run('state:active', ['local']), []);
});

test('ADR-051: results are scoped to the caller before ranking and the limit', async () => {
  // Mallory's three sessions rank above Alice's on every term; Alice still gets only her own.
  const mine = await search(alice, 'flaky co-pilot', 1);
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
  await assert.rejects(search(alice, 'state:open'), (error: Error) =>
    /state: must be active or closed/.test(error.message),
  );
});

test('a search over 200 sessions is sub-second and never opens a .journal file', async () => {
  for (let n = 10; n < 210; n++)
    save(n, n % 2 ? 'alice' : 'mallory', {
      title: `Session ${n}`,
      snippet: `opening prompt ${n} about flaky checkout`,
      links: { repo: 'deeeed/farmslot', prs: [pr('deeeed/farmslot', 4000 + n)] },
    });
  for (const name of ['a.journal', path.join('records', 'b.journal')])
    writeFileSync(path.join(dir, name), 'not json');
  const opened: string[] = [];
  const original = { readFileSync: fs.readFileSync, openSync: fs.openSync, open: fs.open };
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
  });
  syncBuiltinESMExports();
  links.setSessionLinksDirForTests(dir);
  try {
    for (const query of ['flaky checkout', 'pr:4011', 'repo:deeeed/farmslot session']) {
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
    // Search read no record file either, only the credential store and SQLite.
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
});
