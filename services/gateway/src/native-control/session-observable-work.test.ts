import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { NativeSessionObservableWork, NativeSessionSummary } from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'session-observable-work-'));
Object.assign(process.env, { FARMSLOT_HOME: path.join(root, 'home') });
const links = await import('./session-links.js');
const { buildNativeItem } = await import('../workbench/projection-native.js');

links.setSessionLinksDirForTests(path.join(root, 'links'));
after(() => {
  links.setSessionLinksDirForTests(undefined);
  rmSync(root, { recursive: true, force: true });
});

const work: NativeSessionObservableWork = {
  id: 'b'.repeat(32),
  title: 'Lane task',
  state: 'running',
  done: 1,
  total: 2,
  verifiedPass: false,
  updatedAt: 1_797_900_000_000,
};
const row: NativeSessionSummary = {
  id: '00000001-0000-4000-8000-000000000000',
  executionNodeId: 'macwork',
  ownerPrincipalId: 'alice',
  generation: 'gen-1',
  hostPid: 1,
  runner: 'claude',
  nativeSessionId: 'conversation',
  accountContextId: 'ambient',
  cwd: '/work',
  executable: 'claude',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};
/** A row as a node's JSON delivers it: any shape at all. */
const wire = (fields: Record<string, unknown>): NativeSessionSummary =>
  JSON.parse(JSON.stringify({ ...row, ...fields }));
const listed = (session: NativeSessionSummary) =>
  (links.decorateNativeResult({ sessions: [session] }) as { sessions: NativeSessionSummary[] })
    .sessions[0];
const project = (session: NativeSessionSummary, caller: string) =>
  buildNativeItem(
    undefined,
    session,
    false,
    'r',
    { prCiByKey: new Map(), prBranchByKey: new Map() },
    undefined,
    {
      callerPrincipalId: caller,
      ownedPrincipalIds: new Set([caller]),
      callerAuthorized: true,
    },
  ).record;

test('a list and a read pass a node unit through, stripped to its contract', () => {
  const noisy = wire({
    observableWork: { ...work, note: 'private', root: '/Users/someone' },
    observableWorkGuidance: true,
  });
  assert.deepEqual(listed(noisy)?.observableWork, work);
  assert.equal(listed(noisy)?.observableWorkGuidance, true);
  const read = links.decorateNativeResult({ session: noisy }) as { session: NativeSessionSummary };
  assert.deepEqual(read.session.observableWork, work);
});

test('a malformed unit is dropped and its row stays; an older node simply has none', () => {
  const bad = listed(
    wire({ observableWork: { ...work, title: 'x'.repeat(500) }, observableWorkGuidance: 'yes' }),
  );
  assert.equal(bad?.id, row.id);
  assert.equal(bad?.observableWork, undefined);
  assert.equal(bad?.observableWorkGuidance, undefined);
  const older = listed(row);
  assert.equal(older && 'observableWork' in older, false);
});

test('the workbench row carries the unit for its owner and never for another principal', () => {
  const live = wire({ observableWork: work });
  assert.deepEqual(project(live, 'alice').layers.observableWork, work);
  assert.equal(project(live, 'bob').layers.observableWork, undefined);
  assert.equal(project(live, 'bob').foreignRedacted, true);
  const stale = { ...work, freshness: 'stale' as const, headSha: 'a1b2c3d4e5f6' };
  assert.deepEqual(project(wire({ observableWork: stale }), 'alice').layers.observableWork, stale);
  const malformed = wire({ observableWork: { ...work, verifiedPass: 1 } });
  assert.equal('observableWork' in project(malformed, 'alice').layers, false);
});

test('the workbench row carries the size of the session log for its owner alone', () => {
  const live = wire({ journalBytes: 60_000_000 });
  assert.equal(project(live, 'alice').layers.passive.journalBytes, 60_000_000);
  assert.equal(project(live, 'bob').layers.passive.journalBytes, undefined);
  assert.equal('journalBytes' in project(row, 'alice').layers.passive, false);
});
