import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatReviewNote,
  formatReviewNotesBatch,
  isEditableKeyboardEvent,
  isEditableKeyboardTarget,
  isLowSignalDiffPath,
  nextUnviewedDiffPath,
  reviewNoteRef,
  stepDiffIndex,
} from './diff-review-nav-model.js';

test('isLowSignalDiffPath matches lockfiles, snapshots, minified assets, and generated files', () => {
  const lowSignal = [
    'yarn.lock',
    'web/package-lock.json',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'ios/Podfile.lock',
    'Gemfile.lock',
    'src/Button.test.tsx.snap',
    'assets/vendor.min.js',
    'assets/theme.min.css',
    'src/api.generated.ts',
    'src/rpc/events.pb.ts',
    'pkg/rpc/events.pb.go',
  ];
  for (const file of lowSignal) {
    assert.equal(isLowSignalDiffPath(file), true, `expected low-signal: ${file}`);
  }

  const normal = [
    'src/components/diff-review.ts',
    'package.json',
    'docs/guide.md',
    'src/min-width.ts',
    '',
  ];
  for (const file of normal) {
    assert.equal(isLowSignalDiffPath(file), false, `expected normal diff: ${file}`);
  }
});

test('nextUnviewedDiffPath wraps cleanly and returns null when all files are viewed', () => {
  const paths = ['a.ts', 'b.ts', 'c.ts'];
  assert.equal(nextUnviewedDiffPath(paths, 'a.ts', new Set(['a.ts'])), 'b.ts');
  assert.equal(nextUnviewedDiffPath(paths, 'c.ts', new Set(['b.ts', 'c.ts'])), 'a.ts');
  assert.equal(nextUnviewedDiffPath(paths, 'b.ts', new Set(['a.ts', 'b.ts', 'c.ts'])), null);
  assert.equal(nextUnviewedDiffPath(paths, null, new Set(['a.ts'])), 'b.ts');
  assert.equal(nextUnviewedDiffPath([], 'a.ts', new Set()), null);
});

test('stepDiffIndex handles wrapping, clamping, initial negative index, and empty ranges', () => {
  assert.equal(stepDiffIndex(0, 0, 1), -1);
  assert.equal(stepDiffIndex(4, -1, 1), 0);
  assert.equal(stepDiffIndex(4, -1, -1), 3);
  assert.equal(stepDiffIndex(4, 3, 1), 0);
  assert.equal(stepDiffIndex(4, 0, -1), 3);
  assert.equal(stepDiffIndex(4, 3, 1, false), 3);
  assert.equal(stepDiffIndex(4, 0, -1, false), 0);
  assert.equal(stepDiffIndex(4, 1, 1, false), 2);
});

test('formatReviewNotesBatch renders markdown notes and skips blank notes', () => {
  assert.equal(formatReviewNotesBatch([]), '');
  assert.equal(
    formatReviewNotesBatch([{ filename: 'a.ts', lineNumber: 1, code: 'x', note: '   ' }]),
    '',
  );

  const md = formatReviewNotesBatch([
    {
      filename: 'src/auth.ts',
      lineNumber: 42,
      code: 'const token = header.trim();',
      note: 'Guard against undefined header.',
    },
    {
      filename: 'src/config.ts',
      lineNumber: null,
      code: '',
      note: 'Double-check default timeout.',
    },
  ]);

  assert.match(md, /^### Diff review notes \(2\)/);
  assert.match(md, /\*\*`src\/auth\.ts:42`\*\*/);
  assert.match(md, /const token = header\.trim\(\);/);
  assert.match(md, /Guard against undefined header\./);
  assert.match(md, /\*\*`src\/config\.ts`\*\*/);
  assert.match(md, /Double-check default timeout\./);
});

test('isEditableKeyboardTarget detects inputs, textareas, selects, and contentEditable nodes', () => {
  assert.equal(isEditableKeyboardTarget(null), false);
  assert.equal(isEditableKeyboardTarget(undefined), false);

  const fakeTarget = (props: Record<string, unknown>): EventTarget =>
    Object.assign(new EventTarget(), props);

  assert.equal(isEditableKeyboardTarget(fakeTarget({ tagName: 'INPUT' })), true);
  assert.equal(isEditableKeyboardTarget(fakeTarget({ tagName: 'textarea' })), true);
  assert.equal(isEditableKeyboardTarget(fakeTarget({ tagName: 'SELECT' })), true);
  assert.equal(
    isEditableKeyboardTarget(fakeTarget({ tagName: 'DIV', isContentEditable: true })),
    true,
  );
  assert.equal(
    isEditableKeyboardTarget(
      fakeTarget({
        tagName: 'DIV',
        getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
      }),
    ),
    true,
  );
  assert.equal(
    isEditableKeyboardTarget(
      fakeTarget({
        tagName: 'SPAN',
        closest: () => ({ tagName: 'TEXTAREA' }),
      }),
    ),
    true,
  );
  assert.equal(
    isEditableKeyboardTarget(
      fakeTarget({
        tagName: 'BUTTON',
        isContentEditable: false,
        getAttribute: () => null,
        closest: () => null,
      }),
    ),
    false,
  );
});

test('isEditableKeyboardEvent checks composedPath across Shadow DOM hosts', () => {
  const fakeNode = (props: Record<string, unknown>): EventTarget =>
    Object.assign(new EventTarget(), props);

  const shadowHost = fakeNode({
    tagName: 'NATIVE-SESSION-VIEW',
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
  });

  for (const innerEditable of [
    fakeNode({ tagName: 'INPUT' }),
    fakeNode({ tagName: 'TEXTAREA' }),
    fakeNode({ tagName: 'DIV', isContentEditable: true }),
    fakeNode({
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'contenteditable' ? 'plaintext-only' : null),
    }),
  ]) {
    assert.equal(
      isEditableKeyboardTarget(shadowHost, [innerEditable, shadowHost]),
      true,
      'expected shadow-hosted editable target to be detected via composedPath',
    );
    assert.equal(
      isEditableKeyboardEvent({
        target: shadowHost,
        composedPath: () => [innerEditable, shadowHost],
      }),
      true,
    );
  }

  const nonEditableSpan = fakeNode({
    tagName: 'SPAN',
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
  });
  assert.equal(
    isEditableKeyboardEvent({
      target: shadowHost,
      composedPath: () => [nonEditableSpan, shadowHost],
    }),
    false,
  );
});

test('formatReviewNote names the lines, shows their patch text and then the note', () => {
  const note = { filename: 'src/a.ts', lineNumber: 4, code: '+const a = 1;', note: ' Rename. ' };
  assert.equal(formatReviewNote(note), '**`src/a.ts:4`**\n```diff\n+const a = 1;\n```\nRename.');
  assert.equal(reviewNoteRef({ ...note, endLineNumber: 4 }), 'src/a.ts:4');
  assert.equal(reviewNoteRef({ ...note, endLineNumber: 7 }), 'src/a.ts:4-7');
  assert.equal(reviewNoteRef({ ...note, lineNumber: null }), 'src/a.ts');
  assert.match(
    formatReviewNote({ ...note, removed: true }),
    /^\*\*`src\/a\.ts:4`\*\* \(removed\)\n/,
  );
  // Markdown in a diff cannot close the block around it.
  assert.match(formatReviewNote({ ...note, code: '+```ts' }), /\n````diff\n\+```ts\n````\n/);
});
