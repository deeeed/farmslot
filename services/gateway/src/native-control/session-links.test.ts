import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  applyNativeSessionLinksUpdate,
  type NativeSessionSummary,
  normalizeNativeSessionSearchParams,
  type Principal,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'session-links-'));
// Native ownership is read from a real credential store, so the claim checks run the ADR-051 path.
Object.assign(process.env, {
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: '',
});
const { GatewayMethodError } = await import('../core/method-error.js');
const { dropDelete, dropList, dropPush, setClipsDirForTests } = await import('../methods/clip.js');
const { onNativeSessionChange } = await import('../resources/native-session-changes.js');
const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const links = await import('./session-links.js');
const drops = await import('./session-drop-push.js');
await import('./session-drop-changes.js');
const { SessionLinksIndex, SessionLinksStore } = await import('./session-links-store.js');
const { searchSessionLinks } = await import('./session-links-search.js');

/** Alice's sessions matching free text, through the production search. */
function search(index: ReturnType<typeof SessionLinksIndex.open>['index'], text: string) {
  const params = normalizeNativeSessionSearchParams({ query: text });
  assert.ok(params.ok, text);
  return searchSessionLinks(index, [{ owner: 'alice' }], params.value).hits.map((hit) => ({
    executionNodeId: hit.executionNodeId,
    sessionId: hit.sessionId,
  }));
}

/** Node 22.14 and 22.15 ship SQLite without FTS5; the index must fall back there. */
const FTS5 = (() => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(x)');
    return true;
  } catch (error) {
    if (!/no such module: fts5/.test(String(error))) throw error;
    return false;
  } finally {
    db.close();
  }
})();
const FTS_FALLBACK = '[session-links] SQLite has no FTS5; session search falls back to LIKE';

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
// Retirement needs a surviving admin credential.
const farm = auth.writer.createPrincipal({ type: 'service', displayName: 'Automation' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
auth.writer.issueCredential(farm.id, 'Fixture bootstrap');
const person = (displayName: string, id: string) =>
  auth.writer.createPrincipal({ type: 'person', displayName }, [], id);
const alice = person('Alice', 'alice');
const mallory = person('Mallory', 'mallory');
person('Retired', 'retired');
auth.writer.retirePrincipals(['retired']);
const reused = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Reused' },
  [],
  'retired',
  {
    reuseRetiredId: true,
  },
);

const PARENT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const local = (sessionId: string) => ({ executionNodeId: 'local', sessionId });
const session = (id: string, ownerPrincipalId: string, executionNodeId = 'local') => ({
  id,
  executionNodeId,
  ownerPrincipalId,
});
const pr = (number: number) => ({
  host: 'github.com',
  repo: 'deeeed/farmslot',
  number,
  url: `https://github.com/deeeed/farmslot/pull/${number}`,
});
const as = <T>(principal: Principal, run: () => T): T => runWithSessionOriginator(principal, run);

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(root, 'case-'));
  links.setSessionLinksDirForTests(dir);
  setClipsDirForTests(path.join(dir, 'clips'));
});
after(() => {
  links.setSessionLinksDirForTests(undefined);
  setClipsDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof GatewayMethodError && error.code === code;
}

test('records are atomic JSON files and a rebuild keeps manual links and dismissals', () => {
  const record = links.ensureSessionLinksRecord(session(PARENT, 'alice'), {
    workLinks: {
      prs: [{ ...pr(1), source: 'manual', attachedAt: 'now' }],
      tickets: [],
      runIds: [],
      dropIds: [],
    },
  });
  links.saveSessionLinks({ ...record, dismissedAutoLinks: ['prs:github.com/deeeed/farmslot#2'] });
  links.attachAutoLinks(local(PARENT), { prs: [pr(2), pr(3)] });
  const records = path.join(dir, 'records');
  assert.deepEqual(readdirSync(records), [`${PARENT}@local.json`]);

  // Journals sit beside records here on purpose: loading and rebuilding must never open them.
  writeFileSync(path.join(records, `${CHILD}.journal`), 'not json');
  chmodSync(path.join(records, `${CHILD}.journal`), 0o000);
  const warnings: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    links.setSessionLinksDirForTests(undefined);
    rmSync(path.join(dir, 'index.sqlite'), { force: true });
    links.setSessionLinksDirForTests(dir);
    const { index, store } = links.sessionLinks();
    assert.ok(index);
    assert.deepEqual(index.linkKeys('session_prs', local(PARENT)), [
      'github.com/deeeed/farmslot#1',
      'github.com/deeeed/farmslot#3',
    ]);
    assert.deepEqual(store.get(local(PARENT))?.dismissedAutoLinks, [
      'prs:github.com/deeeed/farmslot#2',
    ]);
    links.attachAutoLinks(local(PARENT), { prs: [pr(2)] });
    assert.equal(index.linkKeys('session_prs', local(PARENT)).length, 2);
    index.rebuild(new SessionLinksStore(records).all());
    assert.equal(index.linkKeys('session_prs', local(PARENT)).length, 2);
    assert.deepEqual(search(index, 'farmslot'), [local(PARENT)]);
  } finally {
    console.warn = warn;
  }
  // The only allowed warning is the expected LIKE fallback on a SQLite without FTS5.
  assert.deepEqual(warnings, FTS5 ? [] : [[FTS_FALLBACK]]);
});

test('two nodes that reserve the same session id keep separate records, links, and owners', () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  links.ensureSessionLinksRecord(session(PARENT, 'mallory', 'macwork'));
  const macwork = { executionNodeId: 'macwork', sessionId: PARENT };
  links.attachAutoLinks(macwork, { dropIds: ['drop-m'] });
  assert.deepEqual(readdirSync(path.join(dir, 'records')).sort(), [
    `${PARENT}@local.json`,
    `${PARENT}@macwork.json`,
  ]);
  const { store, index } = links.sessionLinks();
  assert.deepEqual(store.get(local(PARENT))?.workLinks.dropIds, []);
  assert.deepEqual(index?.sessionsLinkedTo('session_drops', 'drop-m'), [macwork]);
  // A row is decorated only from the record of its own node and owner.
  assert.deepEqual(
    links.decorateNativeSession(session(PARENT, 'mallory', 'macwork')).workLinks?.dropIds,
    ['drop-m'],
  );
  assert.equal(
    links.decorateNativeSession(session(PARENT, 'alice', 'macwork')).workLinks,
    undefined,
  );
  assert.throws(
    () => as(alice, () => links.verifySessionClaim(alice, macwork)),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  assert.deepEqual(
    as(alice, () => links.verifySessionClaim(alice, local(PARENT))),
    {
      verified: true,
    },
  );
});

test('a launcher or retired owner gains no claim authority; only current ownership does', () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'), { requestedByPrincipalId: 'mallory' });
  assert.equal(links.sessionLinks().store.get(local(PARENT))?.requestedByPrincipalId, 'mallory');
  assert.throws(
    () => as(mallory, () => links.verifySessionClaim(mallory, local(PARENT))),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  links.ensureSessionLinksRecord(session(OTHER, 'retired'));
  assert.throws(
    () => as(reused, () => links.verifySessionClaim(reused, local(OTHER))),
    rejectsWith('AUTH_FORBIDDEN'),
  );
});

test('a 51st auto drop parks durably, is promoted, then dismissed, and rebuilds stay exact', () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  const drops = Array.from({ length: 53 }, (_, i) => `d${i}`);
  links.attachAutoLinks(local(PARENT), { dropIds: drops });
  const { store, index } = links.sessionLinks();
  assert.ok(index);
  assert.deepEqual(store.get(local(PARENT))?.autoOverflow.dropIds, ['d50', 'd51', 'd52']);
  assert.equal(index.linkKeys('session_drops', local(PARENT)).length, 53);
  const update = (remove: string[]) => {
    const record = store.get(local(PARENT));
    assert.ok(record);
    const applied = applyNativeSessionLinksUpdate(record, { remove: { dropIds: remove } }, 'now');
    assert.ok(applied.ok);
    links.saveSessionLinks({ ...record, ...applied.value });
  };
  update(['d0']);
  assert.equal(store.get(local(PARENT))?.workLinks.dropIds.at(-1), 'd50');
  update(['d50']);
  const keys = () => index.linkKeys('session_drops', local(PARENT));
  assert.equal(keys().includes('d50'), false);
  assert.equal(keys().includes('d0'), false);
  assert.deepEqual(store.get(local(PARENT))?.autoOverflow.dropIds, ['d52']);
  const before = keys();
  index.rebuild(new SessionLinksStore(path.join(dir, 'records')).all());
  assert.deepEqual(keys(), before);
  assert.ok(keys().includes('d52'));
  assert.deepEqual(index.sessionsLinkedTo('session_drops', 'd52'), [local(PARENT)]);
});

test('255 attributed drops keep the projection capped and every drop reachable after rebuild', () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  const id = (n: number) => `d${String(n).padStart(3, '0')}`;
  for (let n = 1; n <= 255; n++) links.attachAutoLinks(local(PARENT), { dropIds: [id(n)] });
  const { store, index } = links.sessionLinks();
  assert.ok(index);
  const projected = links.decorateNativeSession(session(PARENT, 'alice')).workLinks;
  assert.equal(projected?.dropIds.length, 50);
  assert.equal(store.get(local(PARENT))?.autoOverflow.dropIds.length, 205);
  const reachable = () => {
    for (const drop of [id(1), id(51), id(251), id(255)]) {
      assert.deepEqual(search(index, drop), [local(PARENT)], drop);
      assert.deepEqual(index.sessionsLinkedTo('session_drops', drop), [local(PARENT)], drop);
    }
    assert.equal(index.linkKeys('session_drops', local(PARENT)).length, 255);
  };
  reachable();
  index.rebuild(new SessionLinksStore(path.join(dir, 'records')).all());
  reachable();
});

test('a renamed lane keeps its number and drops the description that hid the name', () => {
  const label = (name: string | undefined, laneLabel: string) => {
    const child = { ...session(CHILD, 'alice'), name: 'first' };
    links.saveSessionLinks({
      ...links.ensureSessionLinksRecord(child),
      title: 'first',
      hierarchy: { parentSessionId: PARENT, laneLabel },
    });
    links.noteSessionTitle({ ...child, name });
    return links.decorateNativeSession(child).hierarchy;
  };
  assert.deepEqual(label('second', 'Lane 244: Reply to message'), {
    parentSessionId: PARENT,
    laneLabel: 'Lane 244',
  });
  assert.deepEqual(label('third', 'review lane'), { parentSessionId: PARENT });
  assert.equal(label(undefined, 'Lane 244: Reply')?.laneLabel, 'Lane 244: Reply');
});

test('search uses FTS5 where SQLite has it and LIKE over normalized rows everywhere else', () => {
  for (const fts of [false, true]) {
    const file = path.join(dir, `index-${fts}.sqlite`);
    const { index } = SessionLinksIndex.open(file, { fts });
    assert.equal(index.ftsEnabled, fts && FTS5, `fts=${fts} sqliteFts5=${FTS5}`);
    const record = links.ensureSessionLinksRecord(session(PARENT, 'alice'));
    const titled = {
      ...record,
      title: 'Old 100% title',
      hierarchy: { parentSessionId: OTHER, laneLabel: 'lane-x' },
    };
    index.upsert(titled);
    index.upsert({ ...titled, title: 'Renamed session' });
    index.upsert({
      ...record,
      sessionId: CHILD,
      workLinks: {
        ...record.workLinks,
        tickets: [{ tracker: 'jira', key: 'MM-7', source: 'manual', attachedAt: 'now' }],
      },
    });
    assert.deepEqual(search(index, 'Old'), [], `fts=${fts}`);
    assert.deepEqual(search(index, 'renamed'), [local(PARENT)], `fts=${fts}`);
    assert.deepEqual(search(index, 'lane'), [local(PARENT)], `fts=${fts}`);
    assert.deepEqual(search(index, 'MM-7'), [local(CHILD)], `fts=${fts}`);
    if (!index.ftsEnabled) assert.deepEqual(search(index, '0%'), [], 'LIKE wildcards are escaped');
    index.close();
  }
});

test('parent links fail closed across principals and for unknown parents', async () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  const none = async (): Promise<NativeSessionSummary[]> => [];
  await links.assertParentInScope({ parentSessionId: PARENT }, () => 'alice', none, CHILD);
  await assert.rejects(
    links.assertParentInScope({ parentSessionId: PARENT }, () => 'mallory', none, CHILD),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  await assert.rejects(
    links.assertParentInScope({ parentSessionId: OTHER }, () => 'alice', none, CHILD),
    rejectsWith('INVALID_PARAMS'),
  );
  await assert.rejects(
    links.assertParentInScope({ parentSessionId: CHILD }, () => 'alice', none, CHILD),
    rejectsWith('INVALID_PARAMS'),
  );
});

test('drop.push rejects a claim on another principal session and links an owned one', () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  const claim = { sessionId: PARENT, executionNodeId: 'local' };
  assert.throws(
    () =>
      as(mallory, () => drops.attributedDropPush(mallory, { text: 'spoof', nativeSession: claim })),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  assert.equal(dropList().drops.length, 0);

  const owned = as(alice, () =>
    drops.attributedDropPush(alice, { text: 'report', nativeSession: claim }),
  );
  assert.equal(owned.drop.principalId, 'alice');
  assert.equal('nativeSession' in owned.drop, false);
  assert.deepEqual(owned.nativeSession, { ...claim, verified: true });
  assert.deepEqual(links.sessionLinks().store.get(local(PARENT))?.workLinks.dropIds, [
    owned.drop.id,
  ]);

  const unknown = as(alice, () =>
    drops.attributedDropPush(alice, { text: 'unlinked', nativeSession: { sessionId: OTHER } }),
  );
  assert.equal(unknown.nativeSession?.verified, false);
  assert.equal(links.sessionLinks().store.get(local(OTHER)), undefined);
});

test('a cross-principal run claim is refused before the run exists', async () => {
  links.ensureSessionLinksRecord(session(PARENT, 'alice'));
  await assert.rejects(
    as(mallory, () =>
      links.withRunSessionAttribution(mallory, { nativeSession: { sessionId: PARENT } }, async () =>
        assert.fail('a cross-principal claim must not create a run'),
      ),
    ),
    rejectsWith('AUTH_FORBIDDEN'),
  );
});

test('the visible drops are the newest stored ones; evicted ones only fill what is left', () => {
  setClipsDirForTests(path.join(dir, 'clips'));
  const visible = () =>
    links.decorateNativeSession(session(PARENT, 'alice')).workLinks?.dropIds ?? [];
  let stopListening = () => {};
  const opened = links.sessionLinks().index;
  try {
    links.ensureSessionLinksRecord(session(PARENT, 'alice'));
    // 60 evicted drops were attached first, so they hold every stored place.
    const gone = Array.from({ length: 60 }, (_, i) => `gone-${i}`);
    links.attachAutoLinks(local(PARENT), { dropIds: gone });
    const stored = Array.from({ length: 5 }, (_, i) => dropPush(alice, { text: `d${i}` }).drop.id);
    links.attachAutoLinks(local(PARENT), { dropIds: stored });
    assert.deepEqual(visible(), [...gone.slice(-45), ...stored]);

    // Both ids of the record stay searchable, and a dismissed drop never comes back.
    const { store, index } = links.sessionLinks();
    assert.ok(index);
    for (const id of ['gone-0', stored[4]!])
      assert.deepEqual(index.sessionsLinkedTo('session_drops', id), [local(PARENT)], id);
    const record = store.get(local(PARENT));
    assert.ok(record);
    const applied = applyNativeSessionLinksUpdate(
      record,
      { remove: { dropIds: [stored[4]] } },
      'now',
    );
    assert.ok(applied.ok);
    links.saveSessionLinks({ ...record, ...applied.value });
    links.attachAutoLinks(local(PARENT), { dropIds: [stored[4]!] });
    assert.deepEqual(visible(), [...gone.slice(-46), ...stored.slice(0, 4)]);

    const more = Array.from({ length: 51 }, (_, i) => dropPush(alice, { text: `m${i}` }).drop.id);
    links.attachAutoLinks(local(PARENT), { dropIds: more });
    assert.deepEqual(visible(), more.slice(1));

    // The drop list changing is enough, and wakes this session's readers: the record is the same.
    const same = store.get(local(PARENT));
    let woken = 0;
    stopListening = onNativeSessionChange('local', 'alice', () => woken++);
    dropDelete({ idOrSlug: more[50] });
    assert.equal(woken, 1);
    assert.equal(store.get(local(PARENT)), same);
    assert.deepEqual(visible(), more.slice(0, 50));
    dropPush(alice, { text: 'linked to nothing' });
    assert.equal(woken, 1);
    // A gateway whose Node has no SQLite keeps no index.
    Object.assign(links.sessionLinks(), { index: null });
    dropDelete({ idOrSlug: more[49] });
    dropPush(alice, { text: 'linked to nothing' });
    assert.equal(woken, 2);
  } finally {
    Object.assign(links.sessionLinks(), { index: opened });
    stopListening();
    setClipsDirForTests(undefined);
  }
});
