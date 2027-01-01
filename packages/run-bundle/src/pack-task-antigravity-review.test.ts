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

  // Standalone transcript.jsonl inside an unrelated UUID folder must NOT adopt that folder UUID.
  const unrelatedUuidDir = path.join(root, '11111111-2222-4333-8444-555555555555');
  mkdirSync(unrelatedUuidDir, { recursive: true });
  const flatPath = path.join(unrelatedUuidDir, 'transcript.jsonl');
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

  // Conflicting explicit conversation_ids across Antigravity steps are refused.
  const mixedPath = path.join(root, 'agy-mixed.jsonl');
  writeFileSync(
    mixedPath,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        conversation_id: 'conv-a',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        conversation_id: 'conv-b',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'agy-mixed.farmrun'),
        transcriptPath: mixedPath,
        scrubber: SCRUBBER,
      }),
    /mixes multiple session ids/,
  );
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

  // Conflicting init conversation_ids in stream.jsonl are refused.
  const conflictingStream = path.join(root, 'conflict-stream.jsonl');
  writeFileSync(
    conflictingStream,
    [
      JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: {} }),
      JSON.stringify({ event: 'init', conversation_id: 'conv-2', init: {} }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'conflict-stream.farmrun'),
        transcriptPath: conflictingStream,
        scrubber: SCRUBBER,
      }),
    /mixes multiple session ids/,
  );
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

  // Symlinked --review-dir itself is refused, both with and without a trailing slash.
  const reviewDirLink = path.join(root, 'review-dir-symlink');
  symlinkSync(reviewDir, reviewDirLink);
  for (const candidate of [reviewDirLink, `${reviewDirLink}${path.sep}`]) {
    assert.throws(
      () =>
        packTask({
          taskDir,
          outputPath: path.join(root, 'symlink-dir.farmrun'),
          reviewDir: candidate,
          scrubber: SCRUBBER,
        }),
      /--review-dir must not be a symbolic link/,
    );
  }

  // --review-dir inside the task directory is refused before walking.
  const nestedReviewDir = path.join(taskDir, 'blind');
  mkdirSync(nestedReviewDir, { recursive: true });
  writeFileSync(path.join(nestedReviewDir, 'feedback.md'), '# Nested\n', 'utf8');
  writeFileSync(path.join(nestedReviewDir, 'scratch.txt'), 'unlisted\n', 'utf8');
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'nested-review.farmrun'),
        reviewDir: nestedReviewDir,
        scrubber: SCRUBBER,
      }),
    /--review-dir must be outside the task directory/,
  );
  assert.equal(existsSync(path.join(root, 'nested-review.farmrun')), false);
});

test('packTask accepts native Grok CLI session JSONL (updates, chat_history, events) and imports into session-archives', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pack-task-grok-transcript-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const taskDir = createTaskDir(root);

  const sessionId = 'grok-session-40081';
  const grokSessionDir = path.join(root, '.grok', 'sessions', '%2Frepo', sessionId);
  mkdirSync(grokSessionDir, { recursive: true });

  // 1. updates.jsonl (_x.ai/session/update) with explicit params.sessionId
  const updatesPath = path.join(grokSessionDir, 'updates.jsonl');
  writeFileSync(
    updatesPath,
    [
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_x.ai/session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'turn_completed',
            usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          },
          _meta: { eventId: 'evt-1', agentTimestampMs: 1_764_587_200_000 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const packedUpdates = packTask({
    taskDir,
    outputPath: path.join(root, 'grok-updates.farmrun'),
    transcriptPath: updatesPath,
    scrubber: SCRUBBER,
  });
  assert.equal(packedUpdates.manifest.runs[0]?.transcripts?.[0]?.runner, 'grok');
  assert.equal(packedUpdates.manifest.runs[0]?.transcripts?.[0]?.sessionKey, sessionId);

  // 2. chat_history.jsonl inside .grok/sessions/<repo>/<sessionId>/ extracts path session id
  const chatPath = path.join(grokSessionDir, 'chat_history.jsonl');
  writeFileSync(
    chatPath,
    [
      JSON.stringify({
        type: 'user',
        prompt_index: 0,
        content: [{ type: 'text', text: '<user_query>\nFix bug for alice\n</user_query>' }],
      }),
      JSON.stringify({
        type: 'assistant',
        content: [{ type: 'text', text: 'Done for alice.' }],
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const packedChat = packTask({
    taskDir,
    outputPath: path.join(root, 'grok-chat.farmrun'),
    transcriptPath: chatPath,
    scrubber: SCRUBBER,
  });
  assert.equal(packedChat.manifest.runs[0]?.transcripts?.[0]?.runner, 'grok');
  assert.equal(packedChat.manifest.runs[0]?.transcripts?.[0]?.sessionKey, sessionId);

  // Verify full import round-trip restores runner='grok' into session-archives.
  const farm = path.join(root, 'farm');
  const home = path.join(root, 'home');
  mkdirSync(path.join(farm, '.runs'), { recursive: true });
  mkdirSync(home, { recursive: true });
  const store = await openRunBundleStore({ runsDir: path.join(farm, '.runs'), home, create: true });
  const imported = await importBundle({
    farmslotRoot: farm,
    bundlePath: packedChat.outputPath,
    mode: 'seed',
    retentionStore: store,
  });
  const run = JSON.parse(
    readFileSync(path.join(farm, '.runs', `${imported.importedRunIds[0]}.json`), 'utf8'),
  ) as Run;
  const archive = run.agentContexts?.[0]?.runnerSessionArchives?.[0];
  assert.equal(archive?.runner, 'grok');
  assert.equal(archive?.sessionKey, sessionId);
  assert.match(
    readFileSync(path.join(farm, '.runs', archive!.relativeDir!, 'transcript.jsonl'), 'utf8'),
    /Fix bug for user/,
  );

  // 3. events.jsonl with turn_started + explicit session_id
  const eventsPath = path.join(root, 'events.jsonl');
  writeFileSync(
    eventsPath,
    `${JSON.stringify({
      type: 'turn_started',
      ts: '2026-12-01T11:00:01+00:00',
      session_id: 'grok-evt-99',
      turn_number: 0,
    })}\n`,
    'utf8',
  );
  const packedEvents = packTask({
    taskDir,
    outputPath: path.join(root, 'grok-events.farmrun'),
    transcriptPath: eventsPath,
    scrubber: SCRUBBER,
  });
  assert.equal(packedEvents.manifest.runs[0]?.transcripts?.[0]?.runner, 'grok');
  assert.equal(packedEvents.manifest.runs[0]?.transcripts?.[0]?.sessionKey, 'grok-evt-99');

  // Conflicting explicit session_ids across Grok events are refused.
  const conflictEvents = path.join(root, 'conflict-events.jsonl');
  writeFileSync(
    conflictEvents,
    [
      JSON.stringify({ type: 'turn_started', ts: '2026-12-01T11:00:01+00:00', session_id: 's1' }),
      JSON.stringify({ type: 'turn_ended', ts: '2026-12-01T11:00:05+00:00', session_id: 's2' }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'grok-conflict.farmrun'),
        transcriptPath: conflictEvents,
        scrubber: SCRUBBER,
      }),
    /mixes multiple session ids/,
  );

  // Generic chat JSONL outside a Grok layout without prompt_index is refused as unknown format.
  const genericChat = path.join(root, 'random.jsonl');
  writeFileSync(genericChat, `${JSON.stringify({ role: 'user', content: 'hello' })}\n`, 'utf8');
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'generic-chat.farmrun'),
        transcriptPath: genericChat,
        scrubber: SCRUBBER,
      }),
    /not a Claude, Codex, Pi, Antigravity or Grok session/,
  );

  // Mixed file with one _x.ai/session/update line and an unrelated non-RPC object is refused.
  const mixedUpdates = path.join(root, 'mixed-updates.jsonl');
  writeFileSync(
    mixedUpdates,
    [
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_x.ai/session/update',
        params: { update: { sessionUpdate: 'turn_completed' } },
      }),
      JSON.stringify({ unrelated: 'payload' }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'mixed-updates.farmrun'),
        transcriptPath: mixedUpdates,
        scrubber: SCRUBBER,
      }),
    /not a Claude, Codex, Pi, Antigravity or Grok session/,
  );

  // Version marker alone without method or response shape is refused.
  const versionOnlyUpdate = path.join(root, 'version-only-updates.jsonl');
  writeFileSync(
    versionOnlyUpdate,
    [
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_x.ai/session/update',
        params: { update: { sessionUpdate: 'turn_completed' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', unrelated: true }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'version-only-updates.farmrun'),
        transcriptPath: versionOnlyUpdate,
        scrubber: SCRUBBER,
      }),
    /not a Claude, Codex, Pi, Antigravity or Grok session/,
  );

  // Malformed second _x.ai/session/update with no update payload is refused.
  const malformedUpdate = path.join(root, 'malformed-updates.jsonl');
  writeFileSync(
    malformedUpdate,
    [
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_x.ai/session/update',
        params: { update: { sessionUpdate: 'turn_completed' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: '_x.ai/session/update', params: {} }),
    ].join('\n') + '\n',
    'utf8',
  );
  assert.throws(
    () =>
      packTask({
        taskDir,
        outputPath: path.join(root, 'malformed-updates.farmrun'),
        transcriptPath: malformedUpdate,
        scrubber: SCRUBBER,
      }),
    /not a Claude, Codex, Pi, Antigravity or Grok session/,
  );
});
