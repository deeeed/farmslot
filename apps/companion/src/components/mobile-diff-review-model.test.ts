import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDiffLineCopilotDraft,
  buildDiffLineSelection,
  diffLineNumberForSelection,
  diffProgressSummary,
  formatDiffLineClipboardText,
  formatDiffLineRef,
  isLowSignalDiffFile,
  nextUnviewedFilePath,
  splitDiffPath,
} from './mobile-diff-review-model';

test('isLowSignalDiffFile matches lockfiles, snapshots, minified bundles, and generated files', () => {
  const lowSignal = [
    'yarn.lock',
    'apps/mobile/package-lock.json',
    'pnpm-lock.yaml',
    'rust/Cargo.lock',
    'ios/Podfile.lock',
    'Gemfile.lock',
    'src/__snapshots__/Button.test.tsx.snap',
    'dist/bundle.min.js',
    'public/styles.min.css',
    'src/schema.generated.ts',
    'proto/service.pb.ts',
    'proto/service.pb.go',
  ];
  for (const file of lowSignal) {
    assert.equal(isLowSignalDiffFile(file), true, `expected low-signal: ${file}`);
  }

  const highSignal = [
    'src/components/MobileDiffViewer.tsx',
    'apps/companion/src/lib/diff.ts',
    'README.md',
    'package.json',
    'src/generated-helpers.ts',
    'src/snap-layout.ts',
    '',
  ];
  for (const file of highSignal) {
    assert.equal(isLowSignalDiffFile(file), false, `expected normal diff: ${file}`);
  }
});

test('nextUnviewedFilePath advances to the next unviewed file and wraps around', () => {
  const paths = ['a.ts', 'b.ts', 'c.ts', 'd.ts'];

  assert.equal(nextUnviewedFilePath(paths, 'a.ts', new Set(['a.ts'])), 'b.ts');
  assert.equal(nextUnviewedFilePath(paths, 'a.ts', new Set(['a.ts', 'b.ts'])), 'c.ts');
  assert.equal(nextUnviewedFilePath(paths, 'd.ts', new Set(['c.ts', 'd.ts'])), 'a.ts');
  assert.equal(
    nextUnviewedFilePath(paths, 'b.ts', new Set(['a.ts', 'b.ts', 'c.ts', 'd.ts'])),
    null,
  );
  assert.equal(nextUnviewedFilePath(paths, 'missing.ts', new Set(['a.ts'])), 'b.ts');
  assert.equal(nextUnviewedFilePath([], 'a.ts', new Set()), null);
});

test('diffProgressSummary counts only files present in the current diff', () => {
  const files = [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }];
  const partial = diffProgressSummary(files, new Set(['a.ts', 'stale.ts']));
  assert.deepEqual(partial, {
    viewedCount: 1,
    totalCount: 3,
    complete: false,
    label: '1/3 reviewed',
  });

  const complete = diffProgressSummary(files, new Set(['a.ts', 'b.ts', 'c.ts']));
  assert.deepEqual(complete, {
    viewedCount: 3,
    totalCount: 3,
    complete: true,
    label: '3/3 reviewed',
  });

  const empty = diffProgressSummary([], new Set(['a.ts']));
  assert.deepEqual(empty, {
    viewedCount: 0,
    totalCount: 0,
    complete: false,
    label: '0/0 reviewed',
  });
});

test('splitDiffPath separates basename and directory cleanly', () => {
  assert.deepEqual(splitDiffPath('apps/companion/src/MobileDiffViewer.tsx'), {
    basename: 'MobileDiffViewer.tsx',
    directory: 'apps/companion/src',
  });
  assert.deepEqual(splitDiffPath('yarn.lock'), {
    basename: 'yarn.lock',
    directory: '',
  });
});

test('diff line selection and formatting helpers build clean refs, clipboard text, and drafts', () => {
  assert.equal(
    buildDiffLineSelection('a.ts', {
      type: 'meta',
      text: 'index 123..456',
      oldLine: null,
      newLine: null,
    }),
    null,
  );
  assert.equal(
    diffLineNumberForSelection({ type: 'del', text: 'old', oldLine: 18, newLine: null }),
    18,
  );

  const selection = buildDiffLineSelection('src/auth.ts', {
    type: 'add',
    text: 'if (!token) return null;',
    oldLine: null,
    newLine: 42,
  });
  assert.ok(selection);
  assert.equal(formatDiffLineRef(selection), 'src/auth.ts:42');
  assert.equal(formatDiffLineClipboardText(selection), 'src/auth.ts:42\n+if (!token) return null;');

  const draft = buildDiffLineCopilotDraft(selection, {
    runId: 'run-42',
    ticketOrPr: 'PR #128',
    slotId: 'slot-1',
  });
  assert.match(draft, /src\/auth\.ts:42/);
  assert.match(draft, /\+if \(!token\) return null;/);
  assert.match(draft, /Run: run-42/);
  assert.match(draft, /PR #128/);
  assert.match(draft, /Slot: slot-1/);
});
