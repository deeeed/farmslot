import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseBaseline, scanSourceForFunctionMetrics } from './check-function-complexity.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-function-complexity.mjs', import.meta.url));

function runScript(rootDir, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', rootDir, ...extraArgs], {
    encoding: 'utf8',
  });
}

function makeLongFunction(name, bodyLines) {
  const body = Array.from({ length: bodyLines }, (_, i) => `  const v${i} = ${i};`).join('\n');
  return `export function ${name}() {\n${body}\n  return 0;\n}\n`;
}

function makeComplexFunction(name, branches) {
  const body = Array.from({ length: branches }, (_, i) => `  if (x === ${i}) total += ${i};`).join(
    '\n',
  );
  return `export function ${name}(x: number) {\n  let total = 0;\n${body}\n  return total;\n}\n`;
}

test('AST complexity analyzer measures LOC and cyclomatic complexity accurately without double-counting nested functions', () => {
  const sample = `
export function branched(a: number, b: number, c: number | null) {
  let out = c ?? 0;
  if (a > 0 && b > 0) {
    out += a || b;
  }
  for (let i = 0; i < 3; i++) {
    out += i > 1 ? 1 : 0;
  }
  switch (a) {
    case 1:
      out += 1;
      break;
    case 2:
      out += 2;
      break;
    default:
      break;
  }
  try {
    const helper = (v: number) => (v > 0 && v < 10 ? v : 0);
    out += helper(a);
  } catch {
    out = -1;
  }
  return out;
}

export class Demo {
  run(items: number[]) {
    while (items.length > 0) {
      items.pop();
    }
  }
}
`;
  const metrics = scanSourceForFunctionMetrics('packages/demo/src/sample.ts', sample);
  const branched = metrics.find((m) => m.name === 'branched');
  const helper = metrics.find((m) => m.name === 'branched.helper');
  const method = metrics.find((m) => m.name === 'Demo.run');

  assert.ok(branched);
  // 1 base + ?? + if + && + || + for + ?: + case 1 + case 2 + catch = 10 (default and nested helper excluded)
  assert.equal(branched.complexity, 10);
  assert.equal(branched.lines, 26);

  assert.ok(helper);
  // 1 base + && + ?: = 3
  assert.equal(helper.complexity, 3);
  assert.equal(helper.lines, 1);

  assert.ok(method);
  // 1 base + while = 2
  assert.equal(method.complexity, 2);
});

test('curried arrows are not double-counted, contextual callbacks stay stable, and mismatched thresholds fail closed', () => {
  const sample = `
export const curried = (a: number) => (b: number) => (a > 0 && b > 0 ? a : b);

export function setup() {
  useMemo(() => 1, []);
  registerHandler('save', () => 2);
}
`;
  const metrics = scanSourceForFunctionMetrics('packages/demo/src/callbacks.ts', sample);
  const outer = metrics.find((m) => m.name === 'curried');
  const inner = metrics.find((m) => m.name.startsWith('curried.'));
  assert.equal(outer?.complexity, 1);
  assert.equal(inner?.complexity, 3);
  assert.ok(metrics.some((m) => m.name === 'setup.cb:registerHandler(save)'));

  const withAddedBefore = sample.replace(
    'useMemo(() => 1, []);',
    'useEffect(() => {}, []);\n  useMemo(() => 1, []);',
  );
  const metricsAfter = scanSourceForFunctionMetrics(
    'packages/demo/src/callbacks.ts',
    withAddedBefore,
  );
  assert.ok(metricsAfter.some((m) => m.name === 'setup.cb:registerHandler(save)'));

  assert.throws(
    () =>
      parseBaseline(
        JSON.stringify({
          version: 1,
          thresholds: { maxLines: 120, maxComplexity: 25 },
          entries: {},
        }),
        'baseline.json',
        { expectedMaxLines: 200, expectedMaxComplexity: 25 },
      ),
    /recorded thresholds/,
  );
});

test('CLI blocks new functions over 120 LOC or 25 CC and ignores test files', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fn-complexity-new-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'packages/demo/src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  writeFileSync(
    path.join(dir, 'packages/demo/src/legacy.test.ts'),
    makeLongFunction('hugeTest', 200),
  );
  assert.equal(runScript(dir, ['--write-baseline']).status, 0);
  assert.equal(runScript(dir, ['--strict-stale']).status, 0);

  writeFileSync(path.join(dir, 'packages/demo/src/new-long.ts'), makeLongFunction('tooLong', 118));
  const newLongFail = runScript(dir);
  assert.equal(newLongFail.status, 1, 'new >120 LOC function must fail');
  assert.match(newLongFail.stderr, /NEW\s+packages\/demo\/src\/new-long\.ts::tooLong/);
  rmSync(path.join(dir, 'packages/demo/src/new-long.ts'));

  writeFileSync(
    path.join(dir, 'packages/demo/src/new-complex.ts'),
    makeComplexFunction('tooComplex', 25),
  );
  const newComplexFail = runScript(dir);
  assert.equal(newComplexFail.status, 1, 'new >25 CC function must fail');
  assert.match(newComplexFail.stderr, /NEW\s+packages\/demo\/src\/new-complex\.ts::tooComplex/);
});

test('CLI freezes legacy functions at exact {lines, complexity}, fails on +1 line or +1 complexity, and flags shrunk/stale under --strict-stale', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fn-complexity-ratchet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'packages/demo/src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  writeFileSync(path.join(dir, 'packages/demo/src/legacy.ts'), makeLongFunction('legacyLong', 122));
  assert.equal(runScript(dir, ['--write-baseline']).status, 0);

  // Legacy function growing by +1 line fails
  writeFileSync(path.join(dir, 'packages/demo/src/legacy.ts'), makeLongFunction('legacyLong', 123));
  const growLineFail = runScript(dir);
  assert.equal(growLineFail.status, 1, 'legacy function +1 line must fail');
  assert.match(growLineFail.stderr, /GREW\s+packages\/demo\/src\/legacy\.ts::legacyLong/);

  // Legacy function staying same LOC but growing by +1 complexity fails
  const sameLocHigherCc = makeLongFunction('legacyLong', 122).replace(
    'const v0 = 0;',
    'const v0 = Math.random() > 0 ? 1 : 0;',
  );
  writeFileSync(path.join(dir, 'packages/demo/src/legacy.ts'), sameLocHigherCc);
  const growCcFail = runScript(dir);
  assert.equal(growCcFail.status, 1, 'legacy function +1 complexity must fail');
  assert.match(growCcFail.stderr, /CC=2 \(base 1\)/);

  // Legacy function shrinking passes by default and fails under --strict-stale
  writeFileSync(path.join(dir, 'packages/demo/src/legacy.ts'), makeLongFunction('legacyLong', 120));
  const shrinkPass = runScript(dir);
  assert.equal(shrinkPass.status, 0, shrinkPass.stderr + shrinkPass.stdout);
  assert.match(shrinkPass.stderr, /shrunk:/);
  assert.equal(runScript(dir, ['--strict-stale']).status, 1, '--strict-stale fails on shrunk');

  // Legacy function decomposed below threshold becomes stale and fails under --strict-stale
  writeFileSync(path.join(dir, 'packages/demo/src/legacy.ts'), makeLongFunction('legacyLong', 10));
  const stalePass = runScript(dir);
  assert.equal(stalePass.status, 0, stalePass.stderr + stalePass.stdout);
  assert.match(stalePass.stderr, /stale:/);
  assert.equal(runScript(dir, ['--strict-stale']).status, 1, '--strict-stale fails on stale');
});
