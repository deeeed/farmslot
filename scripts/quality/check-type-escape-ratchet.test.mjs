import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  discoverProductionRoots,
  isIgnoredFile,
} from '../../apps/command-center/scripts/check-type-escape-ratchet.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  'apps/command-center/scripts/check-type-escape-ratchet.mjs',
);

test('discoverProductionRoots includes companion, command-center UI, desktop, services, and all packages', () => {
  const roots = discoverProductionRoots(REPO_ROOT);
  assert.ok(roots.includes('apps/companion/src'), 'missing apps/companion/src');
  assert.ok(roots.includes('apps/command-center/ui/src'), 'missing apps/command-center/ui/src');
  assert.ok(
    roots.includes('apps/command-center-desktop/src'),
    'missing apps/command-center-desktop/src',
  );
  assert.ok(roots.includes('services/gateway/src'), 'missing services/gateway/src');
  assert.ok(roots.includes('services/node/src'), 'missing services/node/src');
  assert.ok(roots.includes('packages/local-store/src'), 'missing packages/local-store/src');
  assert.ok(roots.includes('packages/handoff/src'), 'missing packages/handoff/src');
  assert.ok(roots.includes('packages/recipe-cli/src'), 'missing packages/recipe-cli/src');
  assert.ok(roots.length >= 20, `expected >= 20 workspace roots, got ${roots.length}`);
});

test('isIgnoredFile matches apps/command-center/ui/src/dev/ relative to repo root', () => {
  assert.equal(isIgnoredFile('apps/command-center/ui/src/dev/dev-harness.ts'), true);
  assert.equal(isIgnoredFile('apps/command-center/ui/src/dev/nested/fixture.ts'), true);
  assert.equal(isIgnoredFile('apps/command-center/ui/src/components/app.ts'), false);
  assert.equal(isIgnoredFile('apps/companion/src/dev/helper.ts'), false);
});

test('ratchet blocks new type escapes in apps/companion/src and newly covered packages', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'type-escape-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'apps/companion/src'), { recursive: true });
  mkdirSync(path.join(dir, 'apps/command-center/ui/src/dev'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/sample/src'), { recursive: true });

  writeFileSync(path.join(dir, 'apps/companion/src/clean.ts'), 'export const value: number = 1;\n');
  writeFileSync(
    path.join(dir, 'apps/command-center/ui/src/dev/harness.ts'),
    'export const devOnly = 1 as any;\n',
  );
  writeFileSync(path.join(dir, 'packages/sample/src/clean.ts'), 'export const ok = true;\n');

  const baselinePath = path.join(dir, 'baseline.json');
  const writeRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath, '--write-baseline'],
    { encoding: 'utf8' },
  );
  assert.equal(writeRes.status, 0, writeRes.stderr);
  const parsed = JSON.parse(writeRes.stdout);
  assert.deepEqual(parsed.baseline, [], 'dev harness escape should be ignored');
  writeFileSync(baselinePath, writeRes.stdout);

  const okRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath, '--strict-stale'],
    { encoding: 'utf8' },
  );
  assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);

  writeFileSync(
    path.join(dir, 'apps/companion/src/bad.ts'),
    'export const escaped = ({} as unknown) as string;\n',
  );
  const companionFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(companionFail.status, 1, 'new escape in apps/companion/src must fail');
  assert.match(companionFail.stderr, /apps\/companion\/src\/bad\.ts:as-unknown:as unknown/);
  rmSync(path.join(dir, 'apps/companion/src/bad.ts'));

  writeFileSync(
    path.join(dir, 'packages/sample/src/bad.ts'),
    'export function f(x: any) { return x; }\n',
  );
  const pkgFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(pkgFail.status, 1, 'new escape in packages/*/src must fail');
  assert.match(pkgFail.stderr, /packages\/sample\/src\/bad\.ts:type-any:: any/);

  // Baseline with a fixed escape fails under --strict-stale once removed
  const staleBaseline = path.join(dir, 'stale-baseline.json');
  writeFileSync(
    staleBaseline,
    JSON.stringify({
      version: 2,
      baseline: [{ key: 'packages/sample/src/bad.ts:type-any:: any', count: 1 }],
    }),
  );
  rmSync(path.join(dir, 'packages/sample/src/bad.ts'));
  const staleFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', staleBaseline, '--strict-stale'],
    { encoding: 'utf8' },
  );
  assert.equal(staleFail.status, 1, '--strict-stale must fail when baseline has stale entry');
  assert.match(staleFail.stderr, /stale: packages\/sample\/src\/bad\.ts:type-any:: any/);
});

test('ratchet blocks new `as unknown as` casts in *.test.ts files across src and test roots', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'type-escape-test-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, 'services/gateway/src'), { recursive: true });
  mkdirSync(path.join(dir, 'packages/sample/test'), { recursive: true });

  writeFileSync(
    path.join(dir, 'services/gateway/src/legacy.test.ts'),
    'export const legacy = ({} as unknown as string);\n',
  );
  writeFileSync(
    path.join(dir, 'packages/sample/test/clean.test.ts'),
    '// comments mentioning as unknown as must not fail\nexport const ok = (x: unknown) => x as string;\n',
  );

  const baselinePath = path.join(dir, 'baseline.json');
  const writeRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath, '--write-baseline'],
    { encoding: 'utf8' },
  );
  assert.equal(writeRes.status, 0, writeRes.stderr);
  const parsed = JSON.parse(writeRes.stdout);
  assert.deepEqual(parsed.baseline, [
    { key: 'services/gateway/src/legacy.test.ts:as-unknown-as:as unknown as', count: 1 },
  ]);
  writeFileSync(baselinePath, writeRes.stdout);

  const passRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath, '--strict-stale'],
    { encoding: 'utf8' },
  );
  assert.equal(passRes.status, 0, passRes.stderr + passRes.stdout);

  writeFileSync(
    path.join(dir, 'packages/sample/test/new.test.ts'),
    'export const laundered = ({} as unknown as number);\n',
  );
  const failRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(failRes.status, 1, 'new `as unknown as` in test file must fail');
  assert.match(failRes.stderr, /packages\/sample\/test\/new\.test\.ts:as-unknown-as:as unknown as/);

  writeFileSync(
    path.join(dir, 'packages/sample/test/new.test.ts'),
    'export const parenthesized = (({} as unknown) as number);\n',
  );
  const parenFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--root', dir, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(parenFail.status, 1, 'parenthesized `(x as unknown) as T` in test file must fail');
  assert.match(
    parenFail.stderr,
    /packages\/sample\/test\/new\.test\.ts:as-unknown-as:as unknown as/,
  );
});
