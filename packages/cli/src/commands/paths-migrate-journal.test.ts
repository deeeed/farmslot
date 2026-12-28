import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { migratePaths, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  fixture,
  plannedBody,
  put,
  saveJournal,
} from './paths-migrate.test-support.js';
import { journalLines, latestJournal } from './paths-migrate-journal.js';
import type { MigrationPlan } from './paths-migrate-plan.js';

const STEPS = 25_000;
/** Add moves that never started, as a crash early in a large migration leaves them. */
function addPendingMoves(plan: MigrationPlan, root: string): void {
  for (let index = 0; index < STEPS; index++)
    plan.steps.push({
      kind: 'move',
      source: path.join(root, `pending/run-${index}`),
      target: path.join(root, `moved/run-${index}`),
      method: 'rename',
      bytes: 5,
      expected: { '': { kind: 'file', mode: 0o600, bytes: 5, digest: 'a'.repeat(64) } },
    });
}

test('a journal of 25,000 steps appends state changes and rolls back', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  addPendingMoves(plan, f.root);
  await saveJournal(plan);
  const sizes: number[] = [];
  await assert.rejects(
    migratePaths(f.options, 'apply', {
      async checkpoint(saved, index) {
        sizes.push((await stat(saved.journal)).size);
        if (saved.steps[index].kind === 'write') throw new Error('interrupted');
      },
    }),
    /interrupted/,
  );
  // Each state change appends a line; the 25,000 recorded steps are not written again.
  assert.ok(sizes[0] > STEPS * 100);
  assert.ok(sizes.at(-1)! - sizes[0] < sizes.length * 1000);
  assert.equal((await migratePaths(f.options, 'rollback')).status, 'rolled-back');
  await assertLegacy(f);
});

test('one tree of many files is split across journal lines', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  const move = plan.steps.find((step) => step.kind === 'move');
  assert.ok(move?.kind === 'move');
  for (let index = 0; index < 50_000; index++)
    move.expected[`file-${index}`] = {
      kind: 'file',
      mode: 0o600,
      bytes: 1,
      digest: 'b'.repeat(64),
    };
  for (const line of journalLines(plan)) assert.ok(line.length < 1 << 20, `${line.length}`);
  await saveJournal(plan);
  assert.deepEqual((await latestJournal(f.home))?.steps, JSON.parse(JSON.stringify(plan.steps)));
});

test('an append cut short by a crash is ignored; other damage refuses', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    migratePaths(f.options, 'apply', {
      async checkpoint(plan, index) {
        if (plan.steps[index].kind === 'write') throw new Error('interrupted');
      },
    }),
    /interrupted/,
  );
  const saved = await latestJournal(f.home);
  assert.ok(saved);
  await appendFile(saved.journal, '{"event":"step","index":1,"sta');
  await assertMigrated(f, await migratePaths(f.options, 'apply'));
  await appendFile(saved.journal, '{"event":"step","index":999999,"state":{}}\n');
  await assert.rejects(migratePaths(f.options, 'rollback'), /Invalid migration journal event/);
});

test('native journals stream without entering the plan and keep every other byte', async (t) => {
  const f = await fixture(t);
  await put(path.join(f.home, 'runner-profiles/codex/auth.json'), 'opaque');
  const old = path.join(f.home, 'runner-profiles/codex');
  const next = path.join(f.home, 'config/runner-profiles/codex');
  const file = path.join(f.home, 'native-sessions/sessions/large.journal');
  await put(file, '');
  const text = `quoted \\" ${old} é\u2028 `.repeat(20_000);
  const event = JSON.stringify({ event: { text } }) + '\n';
  const row = (cwd: string) =>
    `{ "context" : {"cwd":"${cwd}"}, "text": ${JSON.stringify(text)} }\n`;
  const expected = createHash('sha256');
  const handle = await open(file, 'w');
  for (let index = 0; index < 16; index++) {
    await handle.write(event + row(old));
    expected.update(event + row(next));
  }
  await handle.close();
  const original = await readFile(file);
  assert.ok(original.length > 16 << 20);
  const plan = await planMigration(f.options);
  assert.deepEqual(plan.conflicts, []);
  const step = plan.steps.find((entry) => entry.kind === 'write' && entry.source === file);
  assert.ok(step?.kind === 'write');
  assert.equal(step.after.digest, expected.digest('hex'));
  assert.deepEqual(step.rewrites, [{ source: old, target: next }]);
  const recorded = [...journalLines(plan)].reduce((sum, line) => sum + line.length, 0);
  assert.ok(recorded < 1 << 20, `journal holds ${recorded} bytes`);
  await migratePaths(f.options, 'apply');
  await migratePaths(f.options, 'rollback');
  assert.ok((await readFile(file)).equals(original));
});

test('a version 1 journal, which embeds document bytes, still resumes and rolls back', async (t) => {
  const f = await fixture(t);
  const {
    sourceHome,
    targetHome: _target,
    sourceDirs: _dirs,
    ...plan
  } = await planMigration(f.options);
  const steps = [];
  for (const step of plan.steps) {
    if (step.kind !== 'write') {
      steps.push(step);
      continue;
    }
    const { before, after: _after, content, ...rest } = step;
    const full = { ...plan, sourceHome, targetHome: sourceHome, sourceDirs: [] };
    const body =
      content.kind === 'manifest'
        ? JSON.stringify({ runId: 'run-a', entries: [] }, null, 2) + '\n'
        : await plannedBody(full, step);
    steps.push({
      ...rest,
      body,
      ...(before && step.source ? { before: await readFile(step.source, 'utf8') } : {}),
    });
  }
  await put(plan.journal, { ...plan, version: 1, home: sourceHome, steps });
  const applied = await migratePaths(f.options, 'apply');
  assert.equal(applied.status, 'complete');
  assert.equal(applied.targetHome, f.home);
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
});
