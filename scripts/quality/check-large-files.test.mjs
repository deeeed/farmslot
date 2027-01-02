import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildBaselineObject,
  classifyFile,
  countLines,
  evaluateLargeFiles,
  parseBaseline,
  serializeBaseline,
} from './check-large-files.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-large-files.mjs', import.meta.url));

function makeLines(count) {
  return `${Array.from({ length: count }, (_, idx) => `export const line${idx} = ${idx};`).join('\n')}\n`;
}

function initTempGitRepo(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'large-files-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

function runScript(repoDir, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', repoDir, ...extraArgs], {
    cwd: repoDir,
    encoding: 'utf8',
  });
}

test('classifyFile applies 500 LOC cap to production code, 1000 LOC to docs/data, and excludes tests/generated', () => {
  assert.deepEqual(classifyFile('packages/cli/src/index.ts'), { kind: 'code', threshold: 500 });
  assert.deepEqual(classifyFile('apps/companion/src/app/(tabs)/runs.tsx'), {
    kind: 'code',
    threshold: 500,
  });
  assert.deepEqual(classifyFile('scripts/tool.mjs'), { kind: 'code', threshold: 500 });
  assert.deepEqual(classifyFile('docs/guide.md'), { kind: 'other', threshold: 1000 });
  assert.deepEqual(classifyFile('config/data.json'), { kind: 'other', threshold: 1000 });

  assert.equal(classifyFile('packages/cli/src/index.test.ts'), null);
  assert.equal(classifyFile('apps/companion/src/app/runs.spec.tsx'), null);
  assert.equal(classifyFile('packages/cli/src/types.d.ts'), null);
  assert.equal(classifyFile('packages/cli/dist/index.js'), null);
  assert.equal(classifyFile('packages/protocol/generated/schema.ts'), null);
  assert.equal(classifyFile('scripts/quality/large-files-baseline.json'), null);
  assert.equal(classifyFile('scripts/quality/function-complexity-baseline.json'), null);
  assert.equal(classifyFile('docs/reference/api.generated.md'), null);
  assert.equal(classifyFile('docs/reference/recipe-cli.md'), null);
  assert.equal(classifyFile('apps/docs/docs/reference/recipe-cli.md'), null);
  assert.equal(classifyFile('CHANGELOG.md'), null);
  assert.equal(classifyFile('packages/cli/CHANGELOG.md'), null);
  assert.deepEqual(classifyFile('docs/OLD-CHANGELOG.md'), { kind: 'other', threshold: 1000 });
});

test('countLines handles empty files and trailing newlines consistently', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\nb'), 2);
});

test('evaluateLargeFiles flags new oversized files and grown frozen files while allowing shrunk files', () => {
  const baseline = parseBaseline(
    serializeBaseline(
      buildBaselineObject([
        { file: 'src/frozen.ts', lines: 600, kind: 'code', threshold: 500 },
        { file: 'src/shrunk.ts', lines: 700, kind: 'code', threshold: 500 },
        { file: 'src/removed.ts', lines: 550, kind: 'code', threshold: 500 },
      ]),
    ),
    'baseline.json',
  );

  const report = evaluateLargeFiles(
    [
      { file: 'src/frozen.ts', lines: 601, kind: 'code', threshold: 500 },
      { file: 'src/shrunk.ts', lines: 650, kind: 'code', threshold: 500 },
      { file: 'src/new-big.ts', lines: 501, kind: 'code', threshold: 500 },
    ],
    baseline,
  );

  assert.equal(report.violationsCount, 2);
  assert.deepEqual(
    report.newViolations.map((entry) => [entry.file, entry.lines, entry.over]),
    [['src/new-big.ts', 501, 1]],
  );
  assert.deepEqual(
    report.grownViolations.map((entry) => [entry.file, entry.baseline, entry.lines, entry.delta]),
    [['src/frozen.ts', 600, 601, 1]],
  );
  assert.deepEqual(
    report.shrunkEntries.map((entry) => [entry.file, entry.baseline, entry.lines, entry.saved]),
    [['src/shrunk.ts', 700, 650, 50]],
  );
  assert.deepEqual(
    report.staleEntries.map((entry) => entry.file),
    ['src/removed.ts'],
  );
});

test('CLI blocks new files >500 LOC, blocks frozen file growing by +1 line, and allows frozen file shrinking', (t) => {
  const dir = initTempGitRepo(t);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });
  writeFileSync(path.join(dir, 'src/legacy.ts'), makeLines(600));
  writeFileSync(path.join(dir, 'src/ok.ts'), makeLines(500));
  writeFileSync(path.join(dir, 'src/big.test.ts'), makeLines(900));

  // Generate baseline
  const update = runScript(dir, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);
  const baselineJson = JSON.parse(
    readFileSync(path.join(dir, 'scripts/quality/large-files-baseline.json'), 'utf8'),
  );
  assert.deepEqual(baselineJson.files, { 'src/legacy.ts': 600 });

  // Clean check passes (including --strict-stale)
  const clean = runScript(dir, ['--strict-stale']);
  assert.equal(clean.status, 0, clean.stderr + clean.stdout);

  // New production file > 500 LOC fails
  writeFileSync(path.join(dir, 'src/new-bloated.ts'), makeLines(501));
  const newFail = runScript(dir);
  assert.equal(newFail.status, 1, 'new file >500 LOC must fail');
  assert.match(newFail.stderr, /NEW\s+src\/new-bloated\.ts: 501 LOC/);
  rmSync(path.join(dir, 'src/new-bloated.ts'));

  // Frozen file growing by +1 line fails
  writeFileSync(path.join(dir, 'src/legacy.ts'), makeLines(601));
  const growFail = runScript(dir);
  assert.equal(growFail.status, 1, 'frozen file growing by +1 line must fail');
  assert.match(growFail.stderr, /GREW\s+src\/legacy\.ts: 601 LOC \(frozen baseline 600 LOC, \+1/);

  // Frozen file shrinking passes by default and warns, while --strict-stale fails
  writeFileSync(path.join(dir, 'src/legacy.ts'), makeLines(580));
  const shrinkPass = runScript(dir);
  assert.equal(shrinkPass.status, 0, shrinkPass.stderr + shrinkPass.stdout);
  assert.match(shrinkPass.stderr, /shrunk: src\/legacy\.ts \(600 -> 580 LOC, -20/);

  const strictFail = runScript(dir, ['--strict-stale']);
  assert.equal(strictFail.status, 1, '--strict-stale must fail when baseline can be tightened');
});
