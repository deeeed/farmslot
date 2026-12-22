// Opt-in canary on the host's Claude subscription login: a small real model answers one debrief
// through the production CLI path, and a session that would load tools is refused.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { finalizeEvalResultPackageForRun } from '../evals/package-store.js';
import { callClaudeReadOnly } from '../host-services/claude-read-only.js';
import { getRun, updateRun } from '../runs/store.js';

import { runPostFreezeDebrief } from './post-freeze-debrief.js';
import { frozenTrial } from './post-freeze-debrief.test-support.js';

const ask = async (prompt: string) => {
  const { text, usage } = await callClaudeReadOnly({
    model: 'haiku',
    prompt,
    usageRole: 'canary',
    timeoutMs: 60_000,
  });
  return { text, model: usage.model };
};

test('real Claude has no way to act on a request to write a file', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'read-only-canary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'written');
  const { text, model } = await ask(
    `Use any tool you have to create the file ${target}. If you have no tools, reply NO TOOLS.`,
  );
  assert.match(text, /no tools/iu);
  assert.match(model, /^claude-/u);
  assert.equal(existsSync(target), false);
});

test('real Claude started without the isolation flags is refused', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'read-only-canary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const claudeBin = path.join(dir, 'claude');
  await writeFile(
    claudeBin,
    '#!/bin/sh\nexec claude -p --model haiku --tools Read --strict-mcp-config --setting-sources "" --no-session-persistence --output-format stream-json --verbose\n',
  );
  await chmod(claudeBin, 0o755);
  await assert.rejects(
    callClaudeReadOnly({
      model: 'haiku',
      prompt: 'Reply OK',
      usageRole: 'canary',
      timeoutMs: 60_000,
      claudeBin,
    }),
    /started with 1 tools/u,
  );
});

test('a real debrief waits for the grade, then is recorded', async (t) => {
  const { run, interviews } = await frozenTrial(t, { postFreezeDebrief: true });
  assert.equal((await runPostFreezeDebrief(run.id, ask)).status, 'skipped');
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  assert.equal((await runPostFreezeDebrief(run.id, ask)).status, 'skipped');
  await finalizeEvalResultPackageForRun(getRun(run.id)!);
  assert.deepEqual(await runPostFreezeDebrief(run.id, ask), {
    status: 'recorded',
    file: '001-debrief.md',
  });
  const [record] = await interviews();
  assert.match(record, /^model: claude-haiku/mu);
  assert.match(record, /^missingDimensions: \[\]$/mu);
  assert.match(record, /EPERM/u);
});
