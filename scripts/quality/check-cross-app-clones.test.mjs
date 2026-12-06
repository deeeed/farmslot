import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  detectCrossAppClones,
  normalizeSourceLines,
  parseBaseline,
} from './check-cross-app-clones.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-cross-app-clones.mjs', import.meta.url));

function runScript(rootDir, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', rootDir, ...extraArgs], {
    encoding: 'utf8',
  });
}

function makeStatements(count, prefix = 'stmt') {
  return Array.from(
    { length: count },
    (_, i) => `  const ${prefix}${i} = computeValue(${i}, '${prefix}-${i}');`,
  ).join('\n');
}

test('normalizeSourceLines strips comments, imports, blank lines, and normalizes whitespace', () => {
  const src = `
import { a, b } from './mod';
import type {
  Foo,
  Bar,
} from './types';

// line comment
/* block
   comment */
/**
 * JSDoc comment that must also be stripped
 * @param x input number
 */
export function demo(x: number) {
  const url = "https://example.com//not-a-comment";
  return    x   +   1;
}
`;
  const lines = normalizeSourceLines('apps/companion/src/demo.ts', src);
  assert.deepEqual(
    lines.map((l) => l.text),
    [
      'export function demo ( x : number ) {',
      'const url = "https://example.com//not-a-comment" ;',
      'return x + 1 ;',
    ],
  );
});

test('normalizeSourceLines handles substituted template literals and regex literals without merging subsequent code', () => {
  const src = `
export function render(x: string) {
  const a = html\`<div>\${x}</div>
    <span>\${x.toUpperCase()}</span>\`;
  const re = /it's\\s+ok/i;
  const b = 1;
  return [a, re, b];
}
`;
  const lines = normalizeSourceLines('apps/command-center/ui/src/view.ts', src);
  assert.ok(lines.some((l) => l.text === "const re = /it's\\s+ok/i ;"));
  assert.ok(lines.some((l) => l.text === 'const b = 1 ;'));
  assert.ok(lines.some((l) => l.text === 'return [ a , re , b ] ;'));
});

test('parseBaseline rejects mismatched minLines threshold', () => {
  assert.throws(
    () =>
      parseBaseline(JSON.stringify({ version: 1, minLines: 25, entries: {} }), 'baseline.json', {
        expectedMinLines: 40,
      }),
    /minLines=25.*minLines=40/,
  );
});

test('detectCrossAppClones coalesces contiguous matches into one maximal span and ignores <25-line blocks', () => {
  const shared30 = makeStatements(30, 'shared');
  const shared20 = makeStatements(20, 'small');
  const compSrc = `export function f() {\n${shared30}\n${shared20}\n  return 1;\n}\n`;
  const ccSrc = `// Different comment and formatting\nexport function g() {\n${shared30.replaceAll(' = ', '   =   ')}\n  const breakLine = 999;\n${shared20}\n  return 2;\n}\n`;

  const clones = detectCrossAppClones(
    [{ file: 'apps/companion/src/a.ts', lines: normalizeSourceLines('a.ts', compSrc) }],
    [{ file: 'apps/command-center/ui/src/b.ts', lines: normalizeSourceLines('b.ts', ccSrc) }],
    { minLines: 25 },
  );
  assert.equal(clones.length, 1);
  assert.equal(clones[0].normalizedLines, 30);
});

test('CLI freezes legacy clone pairs, blocks new or grown clones, and flags shrunk/stale pairs under --strict-stale', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cross-app-clones-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'apps/companion/src'), { recursive: true });
  mkdirSync(path.join(dir, 'apps/command-center/ui/src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  const legacyBlock = makeStatements(28, 'legacy');
  writeFileSync(
    path.join(dir, 'apps/companion/src/legacy.ts'),
    `export function run() {\n${legacyBlock}\n  return 0;\n}\n`,
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/legacy.ts'),
    `export function run() {\n${legacyBlock}\n  return 1;\n}\n`,
  );
  // Test files must be ignored
  const testBlock = makeStatements(30, 'onlyTest');
  writeFileSync(
    path.join(dir, 'apps/companion/src/dup.test.ts'),
    `export function t() {\n${testBlock}\n}\n`,
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/dup.test.ts'),
    `export function t() {\n${testBlock}\n}\n`,
  );

  // Baseline + clean pass
  const writeRes = runScript(dir, ['--write-baseline']);
  assert.equal(writeRes.status, 0, writeRes.stderr + writeRes.stdout);
  const cleanRes = runScript(dir, ['--strict-stale']);
  assert.equal(cleanRes.status, 0, cleanRes.stderr + cleanRes.stdout);

  // Introducing a new cross-app clone pair fails
  const newBlock = makeStatements(26, 'fresh');
  writeFileSync(
    path.join(dir, 'apps/companion/src/fresh.ts'),
    `export function f() {\n${newBlock}\n}\n`,
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/fresh.ts'),
    `export function g() {\n${newBlock}\n}\n`,
  );
  const newFail = runScript(dir);
  assert.equal(newFail.status, 1, 'new cross-app clone pair must fail');
  assert.match(
    newFail.stderr,
    /NEW\s+apps\/companion\/src\/fresh\.ts::apps\/command-center\/ui\/src\/fresh\.ts/,
  );
  rmSync(path.join(dir, 'apps/companion/src/fresh.ts'));
  rmSync(path.join(dir, 'apps/command-center/ui/src/fresh.ts'));

  // Growing a legacy clone block by +1 line fails
  const grownBlock = makeStatements(29, 'legacy');
  writeFileSync(
    path.join(dir, 'apps/companion/src/legacy.ts'),
    `export function run() {\n${grownBlock}\n  return 0;\n}\n`,
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/legacy.ts'),
    `export function run() {\n${grownBlock}\n  return 1;\n}\n`,
  );
  const growFail = runScript(dir);
  assert.equal(growFail.status, 1, 'grown clone block must fail');
  assert.match(
    growFail.stderr,
    /GREW\s+apps\/companion\/src\/legacy\.ts::apps\/command-center\/ui\/src\/legacy\.ts/,
  );

  // Shrinking a legacy clone passes by default and fails under --strict-stale
  const shrunkBlock = makeStatements(26, 'legacy');
  writeFileSync(
    path.join(dir, 'apps/companion/src/legacy.ts'),
    `export function run() {\n${shrunkBlock}\n  return 0;\n}\n`,
  );
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/legacy.ts'),
    `export function run() {\n${shrunkBlock}\n  return 1;\n}\n`,
  );
  const shrinkPass = runScript(dir);
  assert.equal(shrinkPass.status, 0, shrinkPass.stderr + shrinkPass.stdout);
  assert.match(shrinkPass.stderr, /shrunk:/);
  const strictShrunk = runScript(dir, ['--strict-stale']);
  assert.equal(strictShrunk.status, 1, '--strict-stale must fail on shrunk clone');

  // Eliminating clone becomes stale and fails under --strict-stale
  writeFileSync(path.join(dir, 'apps/companion/src/legacy.ts'), 'export const clean = true;\n');
  const stalePass = runScript(dir);
  assert.equal(stalePass.status, 0, stalePass.stderr + stalePass.stdout);
  assert.match(stalePass.stderr, /stale:/);
  const strictStale = runScript(dir, ['--strict-stale']);
  assert.equal(strictStale.status, 1, '--strict-stale must fail on stale clone');
});
