import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type ResetAttemptLine, ResetJournal } from './reset-journal.js';

const REF = `acct_${'a'.repeat(24)}`;
const ALIAS = `acct_${'b'.repeat(24)}`;
const account = (accountRef: string, ...accountRefAliases: string[]) => ({
  accountRef,
  accountRefAliases,
});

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
  assert.equal(after.unresolved(account(ALIAS))?.requestId, 'request-1');
  // A refused retry does not say what became of the first send.
  after.append(line('retried'));
  after.append(line('refused', { reason: 'identity-changed' }));
  assert.equal(new ResetJournal(file).unresolved(account(REF))?.requestId, 'request-1');
  after.append(line('retried'));
  after.append(
    line('settled', {
      outcome: 'alreadyRedeemed',
      limits: 'confirmed',
      confirmedAt: '2026-12-29T10:01:00.000Z',
    }),
  );
  const settled = new ResetJournal(file);
  assert.equal(settled.unresolved(account(REF)), undefined);
  assert.equal(settled.spent(account(ALIAS), 'credit-1')?.result?.outcome, 'alreadyRedeemed');
  assert.equal(settled.supersedes(REF, '2026-12-29T10:00:59.000Z'), true);
  assert.equal(settled.supersedes(REF, '2026-12-29T10:01:00.000Z'), false);
});

test('an attempt refused on its only send leaves the account free', (t) => {
  const { file, line } = journal(t);
  const log = new ResetJournal(file);
  log.append(line('requested'));
  log.append(line('refused', { reason: 'unsupported' }));
  assert.equal(new ResetJournal(file).unresolved(account(REF)), undefined);
});

test('a torn last line is dropped, any other damage stops resets', (t) => {
  const { file, line } = journal(t);
  new ResetJournal(file).append(line('requested'));
  const intact = readFileSync(file, 'utf8');
  appendFileSync(file, '{"event":"reque');
  assert.equal(new ResetJournal(file).unresolved(account(REF))?.requestId, 'request-1');
  assert.equal(readFileSync(file, 'utf8'), intact);
  writeFileSync(file, `not json\n${intact}`);
  assert.throws(() => new ResetJournal(file));
});

test('two workspaces of one email keep separate attempts', (t) => {
  const { file, line } = journal(t);
  const log = new ResetJournal(file);
  log.append(line('requested'));
  const sibling = account(`acct_${'c'.repeat(24)}`, ALIAS);
  assert.equal(log.unresolved(sibling), undefined);
  log.append(line('settled', { outcome: 'reset', limits: 'confirmed' }));
  assert.equal(log.spent(sibling, 'credit-1'), undefined);
});

test('a request that joined an attempt shares its fate after a restart', (t) => {
  const { file, line } = journal(t);
  const log = new ResetJournal(file);
  log.append(line('requested', { creditId: undefined }));
  log.append(line('joined', { creditId: undefined, joinedId: 'request-2' }));
  log.append(line('settled', { creditId: undefined, outcome: 'reset', limits: 'confirmed' }));
  assert.deepEqual(new ResetJournal(file).find('request-2')?.result, {
    requestId: 'request-1',
    outcome: 'reset',
    limits: 'confirmed',
  });
  log.append(line('requested', { requestId: 'request-3' }));
  log.append(line('joined', { requestId: 'request-3', joinedId: 'request-4' }));
  log.append(line('refused', { requestId: 'request-3', reason: 'unavailable' }));
  assert.equal(new ResetJournal(file).find('request-4'), undefined, 'nothing was sent for it');
});

test('a line the disk takes only part of fails, and leaves the history readable', (t) => {
  const { file, line } = journal(t);
  // One 1 KiB block is the most a file may take, so the long line starts with a short write.
  const script = `
    import { ResetJournal } from ${JSON.stringify(new URL('./reset-journal.ts', import.meta.url).href)};
    const log = new ResetJournal(${JSON.stringify(file)});
    log.append(${JSON.stringify(line('requested'))});
    try { log.append(${JSON.stringify(line('requested', { requestId: 'long', profile: 'p'.repeat(2000) }))}); }
    catch (error) { process.stdout.write(error.code); }`;
  const child = spawnSync(
    '/bin/bash',
    [
      '-c',
      'trap "" XFSZ; ulimit -f 1; exec "$@"',
      'bash',
      process.execPath,
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      script,
    ],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TSX_DISABLE_CACHE: '1' },
    },
  );
  assert.equal(child.stdout, 'EFBIG', child.stderr);
  assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify(line('requested'))}\n`);
  assert.equal(new ResetJournal(file).find('request-1')?.sends, 1);
});
