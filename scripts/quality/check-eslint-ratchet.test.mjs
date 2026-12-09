import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluateRatchet, parseCliArgs } from './check-eslint-ratchet.mjs';
import {
  buildEslintArgs,
  eslintCacheFingerprint,
  repoEslintCacheLocation,
} from './eslint-cache.mjs';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const ratchetScript = join(repoRoot, 'scripts/quality/check-eslint-ratchet.mjs');
const requireFromCommandCenter = createRequire(
  new URL('../../apps/command-center/package.json', import.meta.url),
);
const eslintPackagePath = requireFromCommandCenter.resolve('eslint/package.json');
const eslintBin = join(dirname(eslintPackagePath), 'bin/eslint.js');

test('ESLint cache arguments use an explicit content-strategy cache and preserve --fix', () => {
  assert.deepEqual(
    buildEslintArgs({
      cacheLocation: '/repo/.cache/eslint/ratchet.cache',
      fix: true,
    }),
    [
      '.',
      '--format',
      'json',
      '--cache',
      '--cache-location',
      '/repo/.cache/eslint/ratchet.cache',
      '--cache-strategy',
      'content',
      '--fix',
    ],
  );
});

test('ESLint cache location is independent of the invoking Node runtime', () => {
  const cacheLocationForSimulatedInvoker = (_runtimeVersion) =>
    repoEslintCacheLocation({ repoRoot, eslintPackagePath });

  assert.equal(
    cacheLocationForSimulatedInvoker('v22.15.0'),
    cacheLocationForSimulatedInvoker('v26.4.0'),
  );
});

test('ESLint cache fingerprint changes with .tool-versions, ESLint, config, or lockfile', () => {
  const base = {
    eslintVersion: '10.0.0',
    toolVersionsContent: 'nodejs 22.15.0\n',
    configContent: 'config-a',
    lockfileContent: 'lock-a',
  };
  const fingerprint = eslintCacheFingerprint(base);

  assert.notEqual(fingerprint, eslintCacheFingerprint({ ...base, eslintVersion: '10.0.1' }));
  assert.notEqual(
    fingerprint,
    eslintCacheFingerprint({ ...base, toolVersionsContent: 'nodejs 22.16.0\n' }),
  );
  assert.notEqual(fingerprint, eslintCacheFingerprint({ ...base, configContent: 'config-b' }));
  assert.notEqual(fingerprint, eslintCacheFingerprint({ ...base, lockfileContent: 'lock-b' }));
});

test('cached violations remain visible and a cached --fix run still edits the file', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'farmslot-eslint-cache-'));
  const cacheLocation = join(fixture, '.eslintcache');
  const sourcePath = join(fixture, 'input.js');
  writeFileSync(
    join(fixture, 'eslint.config.mjs'),
    `export default [{ rules: { "no-unused-vars": "error", semi: ["error", "always"] } }];\n`,
  );
  writeFileSync(sourcePath, 'const unused = 1\n');

  const first = runFixtureEslint(fixture, cacheLocation, false);
  assert.equal(first.status, 1);
  assert.deepEqual(messageRules(first.stdout), ['no-unused-vars', 'semi']);
  assert.equal(existsSync(cacheLocation), true);

  const fixed = runFixtureEslint(fixture, cacheLocation, true);
  assert.equal(fixed.status, 1);
  assert.equal(readFileSync(sourcePath, 'utf8'), 'const unused = 1;\n');
  assert.deepEqual(messageRules(fixed.stdout), ['no-unused-vars']);

  const cached = runFixtureEslint(fixture, cacheLocation, false);
  assert.equal(cached.status, 1);
  assert.deepEqual(messageRules(cached.stdout), ['no-unused-vars']);
});

function runFixtureEslint(cwd, cacheLocation, fix) {
  return spawnSync(process.execPath, [eslintBin, ...buildEslintArgs({ cacheLocation, fix })], {
    cwd,
    encoding: 'utf8',
  });
}

function messageRules(stdout) {
  const results = JSON.parse(stdout);
  return results.flatMap((result) => result.messages.map((message) => message.ruleId)).sort();
}

test('parseCliArgs parses --files list and comma-separated --files=', () => {
  const list = parseCliArgs(['--files', 'a.ts', 'b.ts', '--strict-stale']);
  assert.equal(list.hasFilesFlag, true);
  assert.equal(list.strictStale, true);
  assert.deepEqual(list.files, ['a.ts', 'b.ts']);

  const csv = parseCliArgs(['--files=a.ts,b.ts']);
  assert.equal(csv.hasFilesFlag, true);
  assert.deepEqual(csv.files, ['a.ts', 'b.ts']);
});

test('evaluateRatchet scopes stale checks to linted files when scopedFiles is provided', () => {
  const result = evaluateRatchet({
    current: [{ key: 'a.ts:eqeqeq', count: 1 }],
    baselineEntries: [
      { key: 'a.ts:eqeqeq', count: 1 },
      { key: 'a.ts:no-unused-vars', count: 1 },
      { key: 'untouched.ts:eqeqeq', count: 2 },
    ],
    scopedFiles: ['a.ts'],
  });
  assert.deepEqual(result.additions, []);
  assert.deepEqual(result.stale, ['a.ts:no-unused-vars']);
});

test('check-eslint-ratchet --files validates only specified files against their baseline entries', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'farmslot-eslint-ratchet-files-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  mkdirSync(join(fixture, 'src'), { recursive: true });
  writeFileSync(
    join(fixture, 'eslint.config.mjs'),
    `export default [{ ignores: ['ignored/**'] }, { rules: { eqeqeq: 'error' } }];\n`,
  );
  writeFileSync(join(fixture, 'src/legacy.js'), 'export const a = 1 == 2;\n');
  writeFileSync(join(fixture, 'src/clean.js'), 'export const b = 1 === 2;\n');
  writeFileSync(join(fixture, 'src/other-broken.js'), 'export const c = 1 == 2;\n');
  mkdirSync(join(fixture, 'ignored'), { recursive: true });
  writeFileSync(join(fixture, 'ignored/skip.js'), 'export const d = 1 == 2;\n');

  const baselinePath = join(fixture, 'baseline.json');
  writeFileSync(
    baselinePath,
    JSON.stringify({ version: 2, baseline: [{ key: 'src/legacy.js:eqeqeq', count: 1 }] }),
  );

  // Clean + legacy-baselined + ignored files pass even while src/other-broken.js is unbaselined.
  const pass = spawnSync(
    process.execPath,
    [
      ratchetScript,
      '--root',
      fixture,
      '--baseline',
      baselinePath,
      '--files',
      'src/clean.js',
      'src/legacy.js',
      'ignored/skip.js',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(pass.status, 0, pass.stderr + pass.stdout);
  assert.match(
    pass.stdout,
    /ESLint ratchet passed \(1 existing issue\(s\) across 3 file\(s\), 0 new\)\./,
  );

  // New violation in a linted file fails immediately.
  const fail = spawnSync(
    process.execPath,
    [
      ratchetScript,
      '--root',
      fixture,
      '--baseline',
      baselinePath,
      '--files',
      'src/other-broken.js',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /src\/other-broken\.js:eqeqeq count 1 > baseline 0/);
});

test('repo eslint.config.mjs enforces anti-slop rules (ban-ts-comment, preserve-caught-error, no-useless-assignment, eqeqeq, @deprecated, unsafeHTML, innerHTML, document.cookie)', async () => {
  const { ESLint } = requireFromCommandCenter('eslint');
  const prev = process.env.FARMSLOT_ESLINT_RATCHET;
  process.env.FARMSLOT_ESLINT_RATCHET = '1';
  try {
    const eslint = new ESLint({ cwd: repoRoot });
    const sample = [
      "import { unsafeHTML } from 'lit/directives/unsafe-html.js';",
      '/** @deprecated remove me */',
      'export function bad(el: HTMLElement, x: number): unknown {',
      '  // @ts-ignore',
      '  let unused = 1;',
      '  unused = 2;',
      '  if (x == 3) {',
      "    el.innerHTML = '<b>hi</b>';",
      "    document.cookie = 'secret=1';",
      '  }',
      '  try {',
      '    return unsafeHTML(String(unused));',
      '  } catch {',
      "    throw new Error('wrapped');",
      '  }',
      '}',
    ].join('\n');
    const [result] = await eslint.lintText(sample, {
      filePath: join(repoRoot, 'apps/command-center/ui/src/components/example-probe.ts'),
    });
    const ruleIds = new Set(result.messages.map((m) => m.ruleId));
    for (const expected of [
      '@typescript-eslint/ban-ts-comment',
      'eqeqeq',
      'no-useless-assignment',
      'no-warning-comments',
      'no-restricted-imports',
      'no-restricted-syntax',
    ]) {
      assert.ok(ruleIds.has(expected), `expected rule ${expected} in [${[...ruleIds].join(', ')}]`);
    }

    const catchSample = [
      'export function badCatch(): void {',
      '  try {',
      '    JSON.parse("{");',
      '  } catch (err) {',
      '    throw new Error(String(err));',
      '  }',
      '}',
    ].join('\n');
    const [catchResult] = await eslint.lintText(catchSample, {
      filePath: join(repoRoot, 'services/gateway/src/example-probe.ts'),
    });
    assert.ok(
      catchResult.messages.some((m) => m.ruleId === 'preserve-caught-error'),
      'expected preserve-caught-error to fire when rethrowing without { cause }',
    );
  } finally {
    if (prev === undefined) delete process.env.FARMSLOT_ESLINT_RATCHET;
    else process.env.FARMSLOT_ESLINT_RATCHET = prev;
  }
});
