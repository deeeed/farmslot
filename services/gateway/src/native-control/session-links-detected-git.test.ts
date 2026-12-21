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

const ID = '00000001-0000-4000-8000-000000000000';
const OTHER = '00000002-0000-4000-8000-000000000000';
const row = (id: string, cwdGit?: NativeSessionCwdGit) => ({
  id,
  executionNodeId: 'macwork',
  ownerPrincipalId: 'alice',
  ...(cwdGit ? { cwdGit } : {}),
});
const listed = (...sessions: ReturnType<typeof row>[]) =>
  (links.decorateNativeResult({ sessions }) as { sessions: NativeSessionSummary[] }).sessions;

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

test('unrecorded and non-git sessions', () => {
  const [detected, plain] = listed(row(ID, { repo: 'scratch', branch: 'main' }), row(OTHER));
  assert.equal(detected?.workLinks?.repo, 'scratch');
  assert.equal(plain?.workLinks, undefined);
  // Another owner's row never writes this owner's record.
  links.ensureSessionLinksRecord(row(OTHER));
  listed({ ...row(OTHER, { repo: 'x/y' }), ownerPrincipalId: 'mallory' });
  assert.deepEqual(find('repo:x/y'), []);
});
