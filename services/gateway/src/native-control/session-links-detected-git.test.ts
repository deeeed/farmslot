import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  type NativeSessionCwdGit,
  type NativeSessionSummary,
  normalizeNativeSessionSearchParams,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'session-links-git-'));
Object.assign(process.env, { FARMSLOT_HOME: path.join(root, 'home') });
const links = await import('./session-links.js');
const { searchSessionLinks } = await import('./session-links-search.js');
const { effectiveWorkLinks } = await import('./session-links-store.js');
const { recordListedSessions } = await import('./session-links-listed.js');

const ID = '00000001-0000-4000-8000-000000000000';
const OTHER = '00000002-0000-4000-8000-000000000000';
const row = (id: string, cwdGit?: NativeSessionCwdGit) => ({
  id,
  executionNodeId: 'macwork',
  ownerPrincipalId: 'alice',
  ...(cwdGit ? { cwdGit } : {}),
});
const listed = (...sessions: Array<ReturnType<typeof row> & { workerManaged?: boolean }>) =>
  (links.decorateNativeResult({ sessions }) as { sessions: NativeSessionSummary[] }).sessions;

const get = (sessionId: string) =>
  links.sessionLinks().store.get({ executionNodeId: 'macwork', sessionId });

function find(query: string): string[] {
  const parsed = normalizeNativeSessionSearchParams({ query });
  assert.ok(parsed.ok, query);
  const { index } = links.sessionLinks();
  assert.ok(index);
  return searchSessionLinks(index, [{ owner: 'alice' }], parsed.value).hits.map((h) => h.sessionId);
}

beforeEach(() => links.setSessionLinksDirForTests(mkdtempSync(path.join(root, 'case-'))));
after(() => {
  links.setSessionLinksDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

test('an existing session heals from its host-detected repo and branch, and search finds it', () => {
  links.ensureSessionLinksRecord(row(ID));
  assert.deepEqual(find('repo:deeeed/farmslot'), []);
  const [session] = listed(row(ID, { repo: 'deeeed/farmslot', branch: 'feat/x' }));
  assert.equal(session?.workLinks?.repo, 'deeeed/farmslot');
  assert.equal(session?.workLinks?.branch, 'feat/x');
  // The detection is kept beside explicit links, never written into them.
  const record = links.sessionLinks().store.get({ executionNodeId: 'macwork', sessionId: ID });
  assert.equal(record?.workLinks.repo, undefined);
  assert.deepEqual(record?.detectedGit, { repo: 'deeeed/farmslot', branch: 'feat/x' });
  assert.deepEqual(find('repo:deeeed/farmslot'), [ID]);
  assert.deepEqual(find('branch:feat/x'), [ID]);
  // A branch switch on the host moves the search hit with it.
  listed(row(ID, { repo: 'deeeed/farmslot', branch: 'feat/y' }));
  assert.deepEqual(find('branch:feat/x'), []);
  assert.deepEqual(find('branch:feat/y'), [ID]);
});

test('explicit repo and branch, and a farm run project, win over detection', () => {
  links.ensureSessionLinksRecord(row(ID), {
    workLinks: {
      prs: [],
      tickets: [],
      runIds: [],
      dropIds: [],
      project: 'farmslot',
      repo: 'operator/choice',
      branch: 'pinned',
    },
  });
  const [session] = listed(row(ID, { repo: 'deeeed/farmslot', branch: 'feat/x' }));
  assert.equal(session?.workLinks?.project, 'farmslot');
  assert.equal(session?.workLinks?.repo, 'operator/choice');
  assert.equal(session?.workLinks?.branch, 'pinned');
  assert.deepEqual(find('repo:deeeed/farmslot'), []);
  assert.deepEqual(find('repo:operator/choice'), [ID]);
  assert.deepEqual(find('branch:pinned'), [ID]);
});

test('a listed session without a record gains one from its own node, so search finds it', () => {
  const rows = [row(ID, { repo: 'scratch', branch: 'main' }), row(OTHER)];
  recordListedSessions('alice', 'macwork', rows);
  const [detected, plain] = listed(...rows);
  assert.equal(detected?.workLinks?.repo, 'scratch');
  assert.equal(plain?.workLinks, undefined);
  assert.equal(get(ID)?.ownerPrincipalId, 'alice');
  assert.equal(get(OTHER), undefined, 'no detection, no record');
  assert.deepEqual(find('repo:scratch'), [ID]);
  assert.deepEqual(find('branch:main'), [ID]);
});

test('rows naming another node or owner, worker rows and malformed values create nothing', () => {
  const detected = { repo: 'x/y', branch: 'main' };
  recordListedSessions('alice', 'biggy', [row(ID, detected)]);
  recordListedSessions('alice', 'macwork', [{ ...row(ID, detected), ownerPrincipalId: 'mallory' }]);
  recordListedSessions('alice', 'macwork', [{ ...row(ID, detected), workerManaged: true }]);
  const malformed = { ...row(ID), cwdGit: JSON.parse('{"repo":{"a":1},"branch":"ok\\nno"}') };
  recordListedSessions('alice', 'macwork', [malformed]);
  assert.equal(get(ID), undefined);
  const [session] = listed(malformed);
  assert.equal(session?.cwdGit, undefined);
  assert.equal(session?.workLinks, undefined);
  // An existing record of another owner is never healed by this owner's row.
  links.ensureSessionLinksRecord(row(OTHER));
  listed({ ...row(OTHER, detected), ownerPrincipalId: 'mallory' });
  assert.deepEqual(find('repo:x/y'), []);
});

test('a list that records a session before its launch returns keeps the launch links', () => {
  recordListedSessions('alice', 'macwork', [row(ID, { repo: 'deeeed/farmslot', branch: 'b' })]);
  const hierarchy = { parentSessionId: OTHER, laneLabel: 'lane' };
  const launched = links.ensureSessionLinksRecord(row(ID), {
    hierarchy,
    workLinks: { prs: [], tickets: [], runIds: [], dropIds: [], project: 'farmslot' },
    requestedByPrincipalId: 'root',
  });
  assert.deepEqual(launched.hierarchy, hierarchy);
  assert.equal(launched.workLinks.project, 'farmslot');
  assert.equal(launched.requestedByPrincipalId, 'root');
  assert.equal(launched.detectedOnly, undefined);
  assert.deepEqual(launched.detectedGit, { repo: 'deeeed/farmslot', branch: 'b' });
  // Once launched, later ensures keep the first writer's links.
  const again = links.ensureSessionLinksRecord(row(ID), { hierarchy: { parentSessionId: ID } });
  assert.deepEqual(again.hierarchy, hierarchy);
});

test('a live row of another owner never inherits a stored detection', () => {
  links.ensureSessionLinksRecord(row(ID));
  listed(row(ID, { repo: 'deeeed/farmslot', branch: 'feat/x' }));
  const record = get(ID);
  assert.equal(effectiveWorkLinks(record, { ownerPrincipalId: 'alice' })?.repo, 'deeeed/farmslot');
  assert.equal(effectiveWorkLinks(record, { ownerPrincipalId: 'mallory' })?.repo, undefined);
});

test('a deleted checkout keeps its last detected repo, so closed lanes stay grouped', () => {
  links.ensureSessionLinksRecord(row(ID));
  listed(row(ID, { repo: 'deeeed/farmslot', branch: 'feat/x' }));
  const [session] = listed(row(ID));
  assert.equal(session?.workLinks?.repo, 'deeeed/farmslot');
  assert.deepEqual(find('repo:deeeed/farmslot'), [ID]);
});
