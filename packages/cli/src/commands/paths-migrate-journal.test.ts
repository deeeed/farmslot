import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  fixture,
  put,
  saveJournal,
} from './paths-migrate.test-support.js';
import { journalLines, latestJournal } from './paths-migrate-journal.js';
import type { MigrationPlan } from './paths-migrate-plan.js';
import { renderWrite } from './paths-migrate-rewrite.js';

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

const stopAtFirstWrite = {
  async checkpoint(plan: MigrationPlan, index: number) {
    if (plan.steps[index].kind === 'write') throw new Error('interrupted');
  },
};

test('applying a journal of 25,000 steps appends state changes', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  addPendingMoves(plan, f.root);
  plan.status = 'applying';
  await saveJournal(plan);
  const sizes: number[] = [];
  await assert.rejects(
    migratePaths(f.options, 'apply', {
      async checkpoint(saved, index) {
        sizes.push((await stat(saved.journal)).size);
        await stopAtFirstWrite.checkpoint(saved, index);
      },
    }),
    /interrupted/,
  );
  // Each state change appends a line; the 25,000 recorded steps are not written again.
  assert.ok(sizes[0] > STEPS * 100);
  assert.ok(sizes.at(-1)! - sizes[0] < sizes.length * 1000);
});

test('a journal of 25,000 steps rolls back', async (t) => {
  const f = await fixture(t);
  await assert.rejects(migratePaths(f.options, 'apply', stopAtFirstWrite), /interrupted/);
  const saved = await latestJournal(f.home);
  assert.ok(saved);
  addPendingMoves(saved, f.root);
  await saveJournal(saved);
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
  await assert.rejects(migratePaths(f.options, 'apply', stopAtFirstWrite), /interrupted/);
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
  for (let index = 0; index < 6; index++) {
    await handle.write(event + row(old));
    expected.update(event + row(next));
  }
  await handle.close();
  const original = await readFile(file);
  assert.ok(original.length > 6 << 20);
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

for (const interrupted of [false, true])
  test(`a version 1 journal resumes and rolls back, interrupted=${interrupted}`, async (t) => {
    const f = await fixture(t);
    let current = await planMigration(f.options);
    if (interrupted) {
      let writes = 0;
      await assert.rejects(
        migratePaths(f.options, 'apply', {
          async checkpoint(saved, index) {
            const step = saved.steps[index];
            if (step.kind === 'write' && step.status === 'done' && ++writes === 3)
              throw new Error('interrupted');
          },
        }),
        /interrupted/,
      );
      current = (await latestJournal(f.home))!;
      assert.ok(current.steps.some((step) => step.kind === 'write' && step.backup));
    }
    const steps = [];
    for (const step of current.steps) {
      if (step.kind !== 'write') {
        steps.push(step);
        continue;
      }
      // Version 1 embedded both versions of each document.
      const { before, after: _after, content: _content, ...rest } = step;
      const chunks: Buffer[] = [];
      const done = step.status === 'done';
      const source = interrupted ? step.target : step.source;
      if (!done && _content.kind === 'manifest' && !interrupted)
        chunks.push(Buffer.from('{ "runId": "run-a", "entries": [] }\n'));
      else if (done) chunks.push(await readFile(step.target));
      else for await (const chunk of renderWrite(current, step, source)) chunks.push(chunk);
      const original = step.backup ?? source;
      steps.push({
        ...rest,
        body: Buffer.concat(chunks).toString('utf8'),
        ...(before && original ? { before: await readFile(original, 'utf8') } : {}),
      });
    }
    const { sourceHome, targetHome: _target, sourceDirs: _dirs, ...plan } = current;
    await put(plan.journal, { ...plan, version: 1, home: sourceHome, steps });
    if (interrupted) {
      await migratePaths(f.options, 'rollback');
      await assertLegacy(f);
    }
    const applied = await migratePaths(f.options, 'apply');
    assert.equal(applied.status, 'complete');
    assert.equal(applied.targetHome, f.home);
    await migratePaths(f.options, 'rollback');
    await assertLegacy(f);
  });
