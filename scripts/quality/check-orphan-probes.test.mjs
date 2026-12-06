import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findOrphanProbes, runCli } from './check-orphan-probes.mjs';

function createFixture(t, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orphan-probes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('passes when probes are referenced via probes/<name> or quoted filename in a probes caller', (t) => {
  const root = createFixture(t, {
    'apps/command-center/probes/alpha.js': '(() => 1)();\n',
    'apps/command-center/scripts/probes/beta.js': '(() => 2)();\n',
    'apps/command-center/probes/.DS_Store': 'ignored\n',
    'scripts/harness.mjs': "const p = 'apps/command-center/probes/alpha.js';\n",
    'apps/command-center/scripts/runner.mjs':
      "const dir = path.join(root, 'probes'); run(path.join(dir, 'beta.js'));\n",
  });
  assert.deepEqual(findOrphanProbes(root), { total: 2, orphans: [] });
  assert.equal(runCli(['--root', root]), 0);
});

test('flags unreferenced probes and ignores self-references, changelogs, baselines, and TS imports', (t) => {
  const root = createFixture(t, {
    'apps/command-center/probes/orphan-a.js': '// Usage: cdp eval --file probes/orphan-a.js\n',
    'apps/command-center/scripts/probes/orphan-b.js': '// probes/orphan-b.js\n',
    'apps/command-center/CHANGELOG.md': '- Added probes/orphan-a.js\n',
    'scripts/quality/large-files-baseline.json':
      '{"apps/command-center/probes/orphan-a.js": 500}\n',
    'apps/command-center/ui/src/foo.ts': "// note about probes\nimport './orphan-b.js';\n",
  });
  assert.deepEqual(findOrphanProbes(root), {
    total: 2,
    orphans: [
      'apps/command-center/probes/orphan-a.js',
      'apps/command-center/scripts/probes/orphan-b.js',
    ],
  });
  assert.equal(runCli(['--root', root]), 1);
});

test('git repo path checks tracked probes and ignores untracked .DS_Store and scratch refs', (t) => {
  const root = createFixture(t, {
    'apps/command-center/probes/live.js': '(() => 1)();\n',
    'apps/command-center/probes/orphan.js': '(() => 2)();\n',
    'package.json': '{"scripts":{"probe":"node apps/command-center/probes/live.js"}}\n',
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  // Untracked Finder artifact and untracked local scratch file must not affect tracked results.
  writeFileSync(path.join(root, 'apps/command-center/probes/.DS_Store'), 'mac\n');
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeFileSync(path.join(root, 'scripts/untracked.mjs'), "'probes/orphan.js'\n");

  assert.deepEqual(findOrphanProbes(root), {
    total: 2,
    orphans: ['apps/command-center/probes/orphan.js'],
  });
});

test('passes cleanly when no probe directories exist', (t) => {
  const root = createFixture(t, {
    'scripts/hello.mjs': 'console.log("hi");\n',
  });
  assert.deepEqual(findOrphanProbes(root), { total: 0, orphans: [] });
});
