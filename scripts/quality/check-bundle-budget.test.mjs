import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildBudgetObject,
  evaluateBundleBudget,
  extractHtmlEntryAssets,
  measureBundle,
  runCli,
} from './check-bundle-budget.mjs';

function createFixtureDist(t, files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cc-bundle-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('extractHtmlEntryAssets parses module scripts and modulepreload links across base paths', (t) => {
  const distDir = createFixtureDist(t, {
    'assets/index-AAA111.js': 'export const ok = 1;\n',
    'assets/vendor-BBB222.js': 'export const v = 2;\n',
    'assets/lazy-CCC333.js': 'export const l = 3;\n',
  });
  const html = `<!doctype html>
<html>
  <head>
    <link rel="modulepreload" crossorigin href="/cc/assets/vendor-BBB222.js" />
    <script type="module" crossorigin src="/cc/assets/index-AAA111.js"></script>
  </head>
</html>`;
  assert.deepEqual(extractHtmlEntryAssets(html, distDir), [
    'assets/index-AAA111.js',
    'assets/vendor-BBB222.js',
  ]);
});

test('passes when cold-start chunks stay within raw/gzip budgets and lazy chunks hold heavy vendors', (t) => {
  const distDir = createFixtureDist(t, {
    'index.html': '<script type="module" src="/assets/index-111111.js"></script>',
    'assets/index-111111.js': 'export const boot = () => import("./start-222222.js");\n',
    'assets/start-222222.js': 'export const app = () => import("./monaco-999999.js");\n',
    'assets/monaco-999999.js': 'window.MonacoEnvironment = {}; /* lazy heavy editor */\n',
    '.vite/manifest.json': JSON.stringify({
      'index.html': {
        file: 'assets/index-111111.js',
        name: 'index',
        src: 'index.html',
        isEntry: true,
        dynamicImports: ['_start-222222.js'],
      },
      '_start-222222.js': {
        file: 'assets/start-222222.js',
        name: 'start',
        isDynamicEntry: true,
        imports: ['index.html'],
        dynamicImports: ['_monaco-999999.js'],
      },
      '_monaco-999999.js': {
        file: 'assets/monaco-999999.js',
        name: 'monaco',
        isDynamicEntry: true,
      },
    }),
  });

  const measurement = measureBundle(distDir);
  assert.deepEqual(measurement.chunks.map((c) => c.file).sort(), [
    'assets/index-111111.js',
    'assets/start-222222.js',
  ]);

  const budget = buildBudgetObject(measurement, {}, 0.2);
  const report = evaluateBundleBudget(measurement, budget);
  assert.equal(report.ok, true);
  assert.deepEqual(report.failures, []);
});

test('fails when initial entry JS exceeds raw or gzip byte budgets', (t) => {
  const largePayload = Array.from(
    { length: 400 },
    (_, i) => `const k${i} = "${i.toString(36)}_${'ab'.repeat(8)}";`,
  ).join('\n');
  const distDir = createFixtureDist(t, {
    'index.html': '<script type="module" src="/assets/index-111111.js"></script>',
    'assets/index-111111.js': largePayload,
  });

  const measurement = measureBundle(distDir);
  const report = evaluateBundleBudget(measurement, {
    budgets: {
      initialEntryRawBytes: 500,
      initialEntryGzipBytes: 200,
      maxInitialChunkRawBytes: 500,
      maxInitialChunkGzipBytes: 200,
    },
    forbiddenEagerVendors: [],
    forbiddenEagerContentSignatures: [],
  });

  assert.equal(report.ok, false);
  const failedMetrics = report.failures.map((f) => f.metric).sort();
  assert.deepEqual(failedMetrics, [
    'initialEntryGzipBytes',
    'initialEntryRawBytes',
    'maxInitialChunkGzipBytes',
    'maxInitialChunkRawBytes',
  ]);
});

test('catches forbidden eager vendors via both chunk name and inlined content signatures', (t) => {
  const distDir = createFixtureDist(t, {
    'index.html':
      '<link rel="modulepreload" href="/assets/mermaid-vendor-AAAAAA.js">' +
      '<script type="module" src="/assets/index-111111.js"></script>',
    'assets/index-111111.js': 'self.MonacoEnvironment = { getWorker() {} };\n',
    'assets/mermaid-vendor-AAAAAA.js': 'export const renderDiagram = () => "ok";\n',
  });

  const measurement = measureBundle(distDir);
  const report = evaluateBundleBudget(measurement, {
    budgets: {
      initialEntryRawBytes: 1_000_000,
      initialEntryGzipBytes: 1_000_000,
      maxInitialChunkRawBytes: 1_000_000,
      maxInitialChunkGzipBytes: 1_000_000,
    },
    forbiddenEagerVendors: ['monaco', 'mermaid'],
    forbiddenEagerContentSignatures: [{ vendor: 'monaco', pattern: 'MonacoEnvironment' }],
  });

  assert.equal(report.ok, false);
  assert.deepEqual(report.failures.map((f) => `${f.vendor}:${f.file}`).sort(), [
    'mermaid:assets/mermaid-vendor-AAAAAA.js',
    'monaco:assets/index-111111.js',
  ]);
});

test('CLI supports --update-baseline and subsequent passing verification', (t) => {
  const rootDir = createFixtureDist(t, {
    'apps/command-center/ui/dist/index.html':
      '<script type="module" src="/assets/index-111111.js"></script>',
    'apps/command-center/ui/dist/assets/index-111111.js': 'export const hi = "hello";\n',
  });

  const updateCode = runCli(['--root', rootDir, '--update-baseline']);
  assert.equal(updateCode, 0);

  const written = JSON.parse(
    readFileSync(path.join(rootDir, 'scripts/quality/bundle-budget.json'), 'utf8'),
  );
  assert.ok(written.budgets.initialEntryRawBytes >= 25);

  const verifyCode = runCli(['--root', rootDir]);
  assert.equal(verifyCode, 0);
});
