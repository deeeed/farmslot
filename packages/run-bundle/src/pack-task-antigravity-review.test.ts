import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  importBundle,
  openRunBundleStore,
  packTask,
  type PackTaskScrubber,
  unpackFarmrunArchive,
} from './index.js';

const SCRUBBER: PackTaskScrubber = {
  text: (content) => {
    if (content.includes('SUPER_SECRET_TOKEN')) {
      return { text: content, refused: 'secret-token' };
    }
    return { text: content.replaceAll('alice', 'user') };
  },
  name: (name) => ({ text: name.replaceAll('alice', 'user') }),
};

function createTaskDir(root: string): string {
  const taskDir = path.join(root, 'task');
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Task\n\n## Description\n\nAntigravity test.\n');
  writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [x] Done\n');
  writeFileSync(
    path.join(taskDir, 'SIGNAL.json'),
    JSON.stringify({ status: 'complete', timestamp: '2026-12-01T12:00:00.000Z' }),
  );
  writeFileSync(
    path.join(taskDir, 'inputs', 'handoff.json'),
    JSON.stringify({
      attemptId: 'attempt-agy-review-1',
      project: 'demo',
      repo: 'owner/demo',
      flow: 'dev',
      startedAt: '2026-12-01T11:00:00.000Z',
      task: { title: 'Antigravity and review-dir fixture' },
    }),
  );
  writeFileSync(path.join(taskDir, 'artifacts', 'pr-description.md'), '# PR\n');
  return taskDir;
}

test('packTask accepts Antigravity transcript.jsonl (path UUID and content-derived session id) and imports into session-archives', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pack-task-agy-transcript-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const taskDir = createTaskDir(root);

  const convId = 'f1690ad3-3404-4026-aa33-f1f64d7fbe74';
  const nestedDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(nestedDir, { recursive: true });
  const transcriptLines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-01T11:00:01Z',
      content: 'Fix the bug for alice',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-01T11:00:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1200,
      cache_read_tokens: 400,
      output_tokens: 250,
      response_id: 'resp-1',
      thinking: 'Inspecting files',
      content: 'Running tests',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'yarn test' } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-01T11:00:08Z',
      content: 'ok',
      exit_code: 0,
    }),
  ].join('\n');

  const fullPath = path.join(nestedDir, 'transcript_full.jsonl');
  writeFileSync(fullPath, `${transcriptLines}\n`, 'utf8');

  const packed = packTask({
    taskDir,
    outputPath: path.join(root, 'agy-full.farmrun'),
    transcriptPath: fullPath,
    scrubber: SCRUBBER,
  });
  assert.equal(packed.manifest.runs[0]?.transcripts?.length, 1);
  assert.equal(packed.manifest.runs[0]?.transcripts?.[0]?.runner, 'antigravity');
  assert.equal(packed.manifest.runs[0]?.transcripts?.[0]?.sessionKey, convId);

  // Import into a target gateway and verify session archive restoration.
  const farm = path.join(root, 'farm');
  const home = path.join(root, 'home');
  mkdirSync(path.join(farm, '.runs'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const store = await openRunBundleStore({ runsDir: path.join(farm, '.runs'), home, create: true });
  const imported = await importBundle({
    farmslotRoot: farm,
    bundlePath: packed.outputPath,
    mode: 'seed',
    retentionStore: store,
  });
  const run = JSON.parse(
    readFileSync(path.join(farm, '.runs', `${imported.importedRunIds[0]}.json`), 'utf8'),
  ) as Run;
  const archive = run.agentContexts?.[0]?.runnerSessionArchives?.[0];
  assert.equal(archive?.runner, 'antigravity');
  assert.equal(archive?.sessionKey, convId);
  const archivedText = readFileSync(
    path.join(farm, '.runs', archive!.relativeDir!, 'transcript.jsonl'),
    'utf8',
  );
  assert.match(archivedText, /Fix the bug for user/);

  // Standalone transcript.jsonl with no UUID in path derives a deterministic session key.
  const flatPath = path.join(root, '40081-neon-transcript.jsonl');
  writeFileSync(flatPath, `${transcriptLines}\n`, 'utf8');
  const packedFlat = packTask({
    taskDir,
    outputPath: path.join(root, 'agy-flat.farmrun'),
    transcriptPath: flatPath,
    scrubber: SCRUBBER,
  });
  const flatSessionKey = packedFlat.manifest.runs[0]?.transcripts?.[0]?.sessionKey ?? '';
  assert.match(flatSessionKey, /^agy-[a-f0-9]{16}$/);
  assert.equal(packedFlat.manifest.runs[0]?.transcripts?.[0]?.runner, 'antigravity');
});

test('packTask accepts Antigravity stream.jsonl and extracts conversation_id', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pack-task-agy-stream-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const taskDir = createTaskDir(root);

  const convId = '42037-neon-conv-1';
  const streamPath = path.join(root, 'stream.jsonl');
  writeFileSync(
    streamPath,
    [
      JSON.stringify({
        event: 'init',
        conversation_id: convId,
        init: { model: 'gemini-4-neon-high' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Hello from alice',
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const packed = packTask({
    taskDir,
    outputPath: path.join(root, 'agy-stream.farmrun'),
    transcriptPath: streamPath,
    scrubber: SCRUBBER,
  });
  assert.equal(packed.manifest.runs[0]?.transcripts?.[0]?.runner, 'antigravity');
  assert.equal(packed.manifest.runs[0]?.transcripts?.[0]?.sessionKey, convId);

  const unpacked = unpackFarmrunArchive(packed.outputPath);
  t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
  const saved = readFileSync(
    path.join(unpacked, packed.manifest.runs[0]!.transcripts![0]!.path),
    'utf8',
  );
  assert.match(saved, /Hello from user/);
});

test('packTask --review-dir attaches only allowlisted review files, scrubs them, and enforces guards', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pack-task-review-dir-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const taskDir = createTaskDir(root);

  const reviewDir = path.join(root, 'ext-review');
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(
    path.join(reviewDir, 'feedback.md'),
    `# Feedback\nReviewed by alice in ${reviewDir}/feedback.md\n`,
    'utf8',
  );
  writeFileSync(
    path.join(reviewDir, 'result.json'),
    JSON.stringify({ verdict: 'approved', reviewer: 'alice' }),
    'utf8',
  );
  writeFileSync(path.join(reviewDir, 'REVIEW.md'), '- [x] Checked\n', 'utf8');
  // Unlisted files must be ignored (strict allowlist).
  writeFileSync(path.join(reviewDir, '.env'), 'SUPER_SECRET_TOKEN=1\n', 'utf8');
  writeFileSync(path.join(reviewDir, 'scratch.txt'), 'not allowlisted\n', 'utf8');

  const packed = packTask({
    taskDir,
    outputPath: path.join(root, 'with-review.farmrun'),
    reviewDir,
    scrubber: SCRUBBER,
  });

  const prefix = `tasks/${packed.runId}/artifacts/review/`;
  assert.ok(packed.manifest.entries[`${prefix}feedback.md`]);
  assert.ok(packed.manifest.entries[`${prefix}result.json`]);
  assert.ok(packed.manifest.entries[`${prefix}REVIEW.md`]);
  assert.equal(packed.manifest.entries[`${prefix}.env`], undefined);
  assert.equal(packed.manifest.entries[`${prefix}scratch.txt`], undefined);

  const unpacked = unpackFarmrunArchive(packed.outputPath);
  t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
  const feedback = readFileSync(path.join(unpacked, `${prefix}feedback.md`), 'utf8');
  assert.match(feedback, /Reviewed by user in <review>\/feedback\.md/);
  assert.ok(packed.missingData.includes('scrubbed:artifacts/review/feedback.md'));

  // Empty review dir (no allowlisted files) is refused.
  const emptyReviewDir = path.join(root, 'empty-review');
  mkdirSync(emptyReviewDir, { recursive: true });
  writeFileSync(path.join(emptyReviewDir, 'other.md'), 'hi\n', 'utf8');
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'empty-review.farmrun'),
        reviewDir: emptyReviewDir,
        scrubber: SCRUBBER,
      }),
    /contains none of feedback\.md, result\.json, REVIEW\.md/,
  );

  // Malformed result.json is refused.
  const badJsonDir = path.join(root, 'bad-json-review');
  mkdirSync(badJsonDir, { recursive: true });
  writeFileSync(path.join(badJsonDir, 'result.json'), '{not-json', 'utf8');
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'bad-json.farmrun'),
        reviewDir: badJsonDir,
        scrubber: SCRUBBER,
      }),
    /not a JSON object/,
  );

  // Symlinked allowlisted file is refused.
  const symlinkDir = path.join(root, 'symlink-review');
  mkdirSync(symlinkDir, { recursive: true });
  symlinkSync(path.join(reviewDir, 'feedback.md'), path.join(symlinkDir, 'feedback.md'));
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'symlink-review.farmrun'),
        reviewDir: symlinkDir,
        scrubber: SCRUBBER,
      }),
    /symbolic link/,
  );

  // Secret in allowlisted file refuses the pack.
  const secretDir = path.join(root, 'secret-review');
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(path.join(secretDir, 'feedback.md'), 'leaked SUPER_SECRET_TOKEN\n', 'utf8');
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'secret-review.farmrun'),
        reviewDir: secretDir,
        scrubber: SCRUBBER,
      }),
    /secret-token/,
  );
  assert.equal(existsSync(path.join(root, 'secret-review.farmrun')), false);
});
