import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { GIT_DIFF_COMMAND } from '@farmslot/agent-runtime/scripts/git-diff.cjs';
import { reviewDiffHash, reviewSnapshotIdentityText } from '@farmslot/protocol';

import { GIT_DIFF_TOO_LARGE_EXIT_CODE } from '../run-engine/diff-artifacts.js';

import {
  cappedCommittedReviewDiffCommand,
  createCanonicalReviewDiffHashStream,
  parseStreamedReviewDiffHashOutput,
  streamReviewDiffHashCommand,
} from './diff-hash-stream.js';

function runBash(cwd: string, command: string) {
  const result = spawnSync('bash', ['-c', command], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

test('createCanonicalReviewDiffHashStream matches reviewDiffHash across chunk splits and edge cases', () => {
  const untrackedFiles = [
    {
      path: 'assets/empty.txt',
      blobSha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
      mode: '100644' as const,
    },
    {
      path: 'scripts/run.sh',
      blobSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mode: '100755' as const,
    },
  ];
  const samples = [
    '',
    [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-export const greeting = "hello";',
      '+export const greeting = "héllo 🌍";',
      '',
    ].join('\n'),
    [
      'diff --git a/empty.txt b/empty.txt',
      'new file mode 100644',
      'index 0000000..e69de29',
      'diff --git a/assets/blob.bin b/assets/blob.bin',
      'index 3333333..4444444 100644',
      'Binary files a/assets/blob.bin and b/assets/blob.bin differ',
      'diff --git a/assets/patch.bin b/assets/patch.bin',
      'index 5555555..6666666 100644',
      'GIT binary patch',
      'literal 4',
      'LcmZQzU|<0R00031',
      '',
      'diff --git a/README.md b/README.md',
      'index 7777777..8888888 100644',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file',
    ].join('\n'),
  ];

  for (const sample of samples) {
    for (const files of [[], untrackedFiles] as const) {
      const expected = reviewDiffHash(reviewSnapshotIdentityText(sample, files));
      for (const chunkSize of [1, 2, 3, 7, 11, 13, 64, 4096]) {
        const stream = createCanonicalReviewDiffHashStream();
        for (let offset = 0; offset < sample.length; offset += chunkSize) {
          stream.push(sample.slice(offset, offset + chunkSize));
        }
        const actual = stream.finish(files);
        assert.equal(
          actual.diffHash,
          expected,
          `hash mismatch for chunkSize=${chunkSize}, untracked=${files.length}`,
        );
        assert.equal(actual.bytes, Buffer.byteLength(sample));
      }
    }
  }
});

test('cappedCommittedReviewDiffCommand and streamReviewDiffHashCommand handle multi-MB commits with tiny output', async (t) => {
  const repo = await mkdtemp(path.join(tmpdir(), 'review-large-commit-hash-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();

  git('init', '-q');
  // Single-line multi-MB text asset (e.g. standalone bundled HTML with embedded data).
  const initialAsset = `<html><body>${'A'.repeat(3 * 1024 * 1024)}</body></html>\n`;
  await writeFile(path.join(repo, 'bundle.standalone.html'), initialAsset);
  await writeFile(path.join(repo, 'index.ts'), 'export const v = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'seed');
  const baseSha = git('rev-parse', 'HEAD');

  const updatedAsset = `<html><body>${'B'.repeat(3 * 1024 * 1024)}</body></html>\n`;
  await writeFile(path.join(repo, 'bundle.standalone.html'), updatedAsset);
  await writeFile(path.join(repo, 'index.ts'), 'export const v = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'update large asset');
  const headSha = git('rev-parse', 'HEAD');

  // Full diff exceeds 6 MiB (> 5 MiB review cap).
  const fullDiff = runBash(repo, `${GIT_DIFF_COMMAND} ${baseSha} ${headSha} -- .`).stdout;
  assert.ok(Buffer.byteLength(fullDiff) > 6 * 1024 * 1024);

  // 1. Capped command exits with sentinel 42 and emits 0 stdout bytes when diff exceeds cap.
  const capped = runBash(repo, cappedCommittedReviewDiffCommand(baseSha, headSha, 5 * 1024 * 1024));
  assert.equal(capped.exitCode, GIT_DIFF_TOO_LARGE_EXIT_CODE);
  assert.equal(capped.stdout, '');
  assert.match(capped.stderr, /farmslot-diff-bytes=/);

  // 2. Capped command returns full diff cleanly when within cap.
  const uncapped = runBash(
    repo,
    cappedCommittedReviewDiffCommand(baseSha, headSha, 8 * 1024 * 1024),
  );
  assert.equal(uncapped.exitCode, 0);
  assert.equal(uncapped.stdout, fullDiff);

  // 3. Streaming hash command emits < 256 bytes JSON and matches in-memory reviewDiffHash bit-for-bit.
  const streamed = runBash(
    repo,
    streamReviewDiffHashCommand({
      baseSha,
      headSha,
      includeUncommitted: false,
      pathspecs: ['.'],
      untrackedFiles: [],
    }),
  );
  assert.equal(streamed.exitCode, 0, streamed.stderr);
  assert.ok(
    Buffer.byteLength(streamed.stdout) < 256,
    `expected compact JSON output, got ${Buffer.byteLength(streamed.stdout)} bytes`,
  );
  const parsed = parseStreamedReviewDiffHashOutput(streamed.stdout);
  assert.equal(parsed.diffHash, reviewDiffHash(fullDiff));
  assert.equal(parsed.bytes, Buffer.byteLength(fullDiff));

  // 4. Modifying a single byte in the multi-MB asset changes diffHash.
  const tweakedAsset = `<html><body>${'B'.repeat(3 * 1024 * 1024 - 1)}C</body></html>\n`;
  await writeFile(path.join(repo, 'bundle.standalone.html'), tweakedAsset);
  git('add', '.');
  git('commit', '-qm', 'single-byte tweak');
  const tweakedHeadSha = git('rev-parse', 'HEAD');
  const tweakedStreamed = runBash(
    repo,
    streamReviewDiffHashCommand({
      baseSha,
      headSha: tweakedHeadSha,
      includeUncommitted: false,
      pathspecs: ['.'],
      untrackedFiles: [],
    }),
  );
  assert.equal(tweakedStreamed.exitCode, 0, tweakedStreamed.stderr);
  const tweakedParsed = parseStreamedReviewDiffHashOutput(tweakedStreamed.stdout);
  assert.notEqual(tweakedParsed.diffHash, parsed.diffHash);

  // 5. Invalid commit SHA returns a real git error (not sentinel 42).
  const badRef = runBash(
    repo,
    cappedCommittedReviewDiffCommand('0'.repeat(40), headSha, 5 * 1024 * 1024),
  );
  assert.notEqual(badRef.exitCode, 0);
  assert.notEqual(badRef.exitCode, GIT_DIFF_TOO_LARGE_EXIT_CODE);
});
