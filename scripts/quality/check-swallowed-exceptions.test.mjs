import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { scanSourceForSwallowedExceptions } from './check-swallowed-exceptions.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-swallowed-exceptions.mjs', import.meta.url));

test('AST scanner catches bare .catch() and empty catch blocks without false positives in strings/comments or handled catches', () => {
  const sample = `
// Mentioning .catch(() => {}) in a comment must not trigger.
const doc = "do not write .catch(() => {}) or try {} catch {}";

async function violations(p: Promise<void>) {
  await p.catch(() => {});
  await p.catch(function () {});
  await p.catch(() => undefined);
  await p.catch(() => null);
  await p.catch(() => false);
  await p.catch(() => void 0);
  await p.catch(() => { return null; });
  await p?.catch(() => {});
  try {
    await p;
  } catch {}
  try {
    await p;
  } catch (err) {
    // comment-only empty catch block
  }
}

async function allowed(p: Promise<void>) {
  await p.catch((err) => {
    console.error(err);
  });
  await p.catch((err) => fallback(err));
  try {
    await p;
  } catch (err) {
    console.warn('failed', err);
  }
}
`;
  const findings = scanSourceForSwallowedExceptions('packages/demo/src/sample.ts', sample);
  assert.deepEqual(
    findings.map((item) => item.kind),
    [
      'bare-catch-empty',
      'bare-catch-empty',
      'bare-catch-noop',
      'bare-catch-noop',
      'bare-catch-noop',
      'bare-catch-noop',
      'bare-catch-noop',
      'bare-catch-empty',
      'empty-catch-block',
      'empty-catch-block',
    ],
  );
});

test('CLI blocks new swallowed exceptions, passes when legacy count shrinks, and flags stale entries under --strict-stale', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'swallowed-exceptions-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'packages/demo/src/generated'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/demo/src/build'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  writeFileSync(
    path.join(dir, 'packages/demo/src/legacy.ts'),
    'export const a = Promise.resolve().catch(() => {});\nexport const b = Promise.resolve().catch(() => {});\n',
  );
  writeFileSync(
    path.join(dir, 'packages/demo/src/demo.test.ts'),
    'export const ignoredInTest = Promise.resolve().catch(() => {});\n',
  );
  writeFileSync(
    path.join(dir, 'packages/demo/src/generated/gen.ts'),
    'export const ignoredGenerated = Promise.resolve().catch(() => {});\n',
  );
  writeFileSync(
    path.join(dir, 'packages/demo/src/build/out.ts'),
    'export const ignoredBuild = Promise.resolve().catch(() => {});\n',
  );

  const update = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir, '--update-baseline'], {
    encoding: 'utf8',
  });
  assert.equal(update.status, 0, update.stderr);

  const clean = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir, '--strict-stale'], {
    encoding: 'utf8',
  });
  assert.equal(clean.status, 0, clean.stderr + clean.stdout);

  // Adding a new swallowed exception in a new file fails
  writeFileSync(
    path.join(dir, 'packages/demo/src/new-bad.ts'),
    'export const bad = Promise.resolve().catch(() => null);\n',
  );
  const newFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });
  assert.equal(newFail.status, 1, 'new swallowed exception must fail');
  assert.match(
    newFail.stderr,
    /packages\/demo\/src\/new-bad\.ts:bare-catch-noop: count 1 > baseline 0/,
  );
  rmSync(path.join(dir, 'packages/demo/src/new-bad.ts'));

  // Increasing count in a baselined file fails
  writeFileSync(
    path.join(dir, 'packages/demo/src/legacy.ts'),
    'export const a = Promise.resolve().catch(() => {});\nexport const b = Promise.resolve().catch(() => {});\nexport const c = Promise.resolve().catch(() => {});\n',
  );
  const growFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });
  assert.equal(growFail.status, 1, 'increased swallowed exception count must fail');
  assert.match(
    growFail.stderr,
    /packages\/demo\/src\/legacy\.ts:bare-catch-empty: count 3 > baseline 2/,
  );

  // Reducing count passes by default, fails under --strict-stale
  writeFileSync(
    path.join(dir, 'packages/demo/src/legacy.ts'),
    'export const a = Promise.resolve().catch(() => {});\n',
  );
  const shrinkPass = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], {
    encoding: 'utf8',
  });
  assert.equal(shrinkPass.status, 0, shrinkPass.stderr + shrinkPass.stdout);
  assert.match(
    shrinkPass.stderr,
    /shrunk: packages\/demo\/src\/legacy\.ts:bare-catch-empty \(2 -> 1\)/,
  );

  const strictFail = spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir, '--strict-stale'], {
    encoding: 'utf8',
  });
  assert.equal(strictFail.status, 1, '--strict-stale must fail when legacy count shrinks');
});
