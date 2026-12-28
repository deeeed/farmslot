import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type ResetAttemptLine, ResetJournal } from './reset-journal.js';

const REF = `acct_${'a'.repeat(24)}`;
const ALIAS = `acct_${'b'.repeat(24)}`;

function journal(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'reset-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'account-resets.ndjson');
  const line = (
    event: ResetAttemptLine['event'],
    extra: Partial<ResetAttemptLine> = {},
  ): ResetAttemptLine => ({
    event,
    at: '2026-12-29T10:00:00.000Z',
    actor: 'owner',
    requestId: 'request-1',
    accountRef: REF,
    accountRefAliases: [ALIAS],
    machine: 'mini',
    runner: 'codex',
    profile: 'ambient',
    creditId: 'credit-1',
    ...extra,
  });
  return { file, line };
}

test('a restart keeps an unanswered attempt on its first request id, for every alias', (t) => {
  const { file, line } = journal(t);
  const before = new ResetJournal(file);
  before.append(line('requested'));
  before.append(line('unresolved'));
  const after = new ResetJournal(file);
  assert.equal(after.unresolved([ALIAS])?.requestId, 'request-1');
  // A refused retry does not say what became of the first send.
  after.append(line('retried'));
  after.append(line('refused', { reason: 'identity-changed' }));
  assert.equal(new ResetJournal(file).unresolved([REF])?.requestId, 'request-1');
  after.append(line('retried'));
  after.append(
    line('settled', {
      outcome: 'alreadyRedeemed',
      limits: 'confirmed',
      confirmedAt: '2026-12-29T10:01:00.000Z',
    }),
  );
  const settled = new ResetJournal(file);
  assert.equal(settled.unresolved([REF]), undefined);
  assert.equal(settled.spent([ALIAS], 'credit-1')?.result?.outcome, 'alreadyRedeemed');
  assert.equal(settled.supersedes(REF, '2026-12-29T10:00:59.000Z'), true);
  assert.equal(settled.supersedes(REF, '2026-12-29T10:01:00.000Z'), false);
});

test('an attempt refused on its only send leaves the account free', (t) => {
  const { file, line } = journal(t);
  const log = new ResetJournal(file);
  log.append(line('requested'));
  log.append(line('refused', { reason: 'unsupported' }));
  assert.equal(new ResetJournal(file).unresolved([REF]), undefined);
});

test('a torn last line is dropped, any other damage stops resets', (t) => {
  const { file, line } = journal(t);
  new ResetJournal(file).append(line('requested'));
  const intact = readFileSync(file, 'utf8');
  appendFileSync(file, '{"event":"reque');
  assert.equal(new ResetJournal(file).unresolved([REF])?.requestId, 'request-1');
  assert.equal(readFileSync(file, 'utf8'), intact);
  writeFileSync(file, `not json\n${intact}`);
  assert.throws(() => new ResetJournal(file));
});
