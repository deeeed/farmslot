import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import type { NativeSessionSummary, Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { dropList, setClipsDirForTests } from '../methods/clip.js';

import {
  assertParentInScope,
  attachAutoLinks,
  attachRunPublication,
  attributedDropPush,
  ensureSessionLinksRecord,
  saveSessionLinks,
  sessionLinks,
  setSessionLinksDirForTests,
  withRunSessionAttribution,
} from './session-links.js';
import { SessionLinksStore } from './session-links-store.js';

const root = mkdtempSync(path.join(tmpdir(), 'session-links-'));
const PARENT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const session = (id: string, ownerPrincipalId: string) => ({
  id,
  executionNodeId: 'local',
  ownerPrincipalId,
});
const principal = (id: string): Principal => ({
  id,
  subject: { type: 'person', displayName: id },
  roles: [],
});
const pr = (number: number) => ({
  host: 'github.com',
  repo: 'deeeed/farmslot',
  number,
  url: `https://github.com/deeeed/farmslot/pull/${number}`,
});

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(root, 'case-'));
  setSessionLinksDirForTests(dir);
  setClipsDirForTests(path.join(dir, 'clips'));
});
after(() => {
  setSessionLinksDirForTests(undefined);
  setClipsDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof GatewayMethodError && error.code === code;
}

test('records are atomic JSON files and a rebuild keeps manual links and dismissals', () => {
  const record = ensureSessionLinksRecord(session(PARENT, 'alice'), {
    workLinks: {
      prs: [{ ...pr(1), source: 'manual', attachedAt: 'now' }],
      tickets: [],
      runIds: [],
      dropIds: [],
    },
  });
  saveSessionLinks({ ...record, dismissedAutoLinks: ['prs:github.com/deeeed/farmslot#2'] });
  attachAutoLinks(PARENT, { prs: [pr(2), pr(3)] });
  const records = path.join(dir, 'records');
  assert.deepEqual(readdirSync(records), [`${PARENT}.json`]);

  // Journals sit beside records here on purpose: loading and rebuilding must never open them.
  writeFileSync(path.join(records, `${CHILD}.journal`), 'not json');
  chmodSync(path.join(records, `${CHILD}.journal`), 0o000);
  const warnings: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    setSessionLinksDirForTests(undefined);
    rmSync(path.join(dir, 'index.sqlite'), { force: true });
    setSessionLinksDirForTests(dir);
    const { index, store } = sessionLinks();
    assert.ok(index);
    assert.deepEqual(index.linkKeys('session_prs', PARENT), [
      'github.com/deeeed/farmslot#1',
      'github.com/deeeed/farmslot#3',
    ]);
    assert.deepEqual(store.get(PARENT)?.dismissedAutoLinks, ['prs:github.com/deeeed/farmslot#2']);
    attachAutoLinks(PARENT, { prs: [pr(2)] });
    assert.equal(
      index.linkKeys('session_prs', PARENT).includes('github.com/deeeed/farmslot#2'),
      false,
    );
    index.rebuild(new SessionLinksStore(records).all());
    assert.equal(index.linkKeys('session_prs', PARENT).length, 2);
    assert.deepEqual(index.search('farmslot'), [PARENT]);
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warnings, []);
});

test('parent links fail closed across principals and for unknown parents', async () => {
  ensureSessionLinksRecord(session(PARENT, 'alice'));
  const none = async (): Promise<NativeSessionSummary[]> => [];
  await assertParentInScope({ parentSessionId: PARENT }, () => 'alice', none, CHILD);
  await assert.rejects(
    assertParentInScope({ parentSessionId: PARENT }, () => 'mallory', none, CHILD),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  await assert.rejects(
    assertParentInScope({ parentSessionId: OTHER }, () => 'alice', none, CHILD),
    rejectsWith('INVALID_PARAMS'),
  );
  await assert.rejects(
    assertParentInScope({ parentSessionId: CHILD }, () => 'alice', none, CHILD),
    rejectsWith('INVALID_PARAMS'),
  );
});

test('drop.push rejects a claim on another principal session and links an owned one', () => {
  ensureSessionLinksRecord(session(PARENT, 'alice'));
  assert.throws(
    () =>
      attributedDropPush(principal('mallory'), {
        text: 'spoof',
        nativeSession: { sessionId: PARENT, executionNodeId: 'local' },
      }),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  assert.equal(dropList().drops.length, 0);

  const owned = attributedDropPush(principal('alice'), {
    text: 'report',
    nativeSession: { sessionId: PARENT, executionNodeId: 'local' },
  });
  assert.equal(owned.drop.principalId, 'alice');
  assert.equal('nativeSession' in owned.drop, false);
  assert.deepEqual(owned.nativeSession, {
    sessionId: PARENT,
    executionNodeId: 'local',
    verified: true,
  });
  assert.deepEqual(sessionLinks().store.get(PARENT)?.workLinks.dropIds, [owned.drop.id]);

  const unknown = attributedDropPush(principal('alice'), {
    text: 'unlinked',
    nativeSession: { sessionId: OTHER, executionNodeId: 'local' },
  });
  assert.equal(unknown.nativeSession?.verified, false);
  assert.equal(sessionLinks().store.get(OTHER), undefined);
});

test('a claimed run links to its session and its PR publication follows', async () => {
  ensureSessionLinksRecord(session(PARENT, 'alice'));
  await assert.rejects(
    withRunSessionAttribution(
      principal('mallory'),
      { nativeSession: { sessionId: PARENT } },
      async () => assert.fail('a cross-principal claim must not create a run'),
    ),
    rejectsWith('AUTH_FORBIDDEN'),
  );
  let created: unknown;
  await withRunSessionAttribution(
    principal('alice'),
    { taskFile: 't.md', nativeSession: { sessionId: PARENT } },
    async (params) => {
      created = params;
      return { run: { id: 'run-1', project: 'farmslot', familyId: 'fam-1', branch: 'feat/x' } };
    },
  );
  assert.deepEqual(created, { taskFile: 't.md' });
  attachRunPublication('run-1', { host: 'github.com', repo: 'deeeed/farmslot', number: 9 });
  const links = sessionLinks().store.get(PARENT)?.workLinks;
  assert.deepEqual(links?.runIds, ['run-1']);
  assert.equal(links?.branch, 'feat/x');
  assert.deepEqual(
    links?.prs.map((link) => [link.number, link.role, link.source]),
    [[9, 'created', 'auto']],
  );
  assert.deepEqual(
    sessionLinks().index?.sessionsLinkedTo('session_prs', 'github.com/deeeed/farmslot#9'),
    [PARENT],
  );
});
