#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const packageRoot = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));

assert.equal(packageJson.name, '@farmslot/skills');
assert.ok(packageJson.bin['farmslot-skills']);

for (const skillName of [
  'recipe-cook',
  'recipe-quality',
  'recipe-doctor',
  'recipe-harness',
  'proof-before-pr',
  'observable-work',
  'local-eval',
  'project-adopt',
  'packet',
  'farmslot-session',
  'farmslot-drop',
  'task-resume',
  'operator-learn',
  'retro-bulk',
  'worker-template-quality',
]) {
  assert.ok(fs.existsSync(path.join(packageRoot, 'skills', skillName, 'SKILL.md')));
}

const list = spawnSync(
  process.execPath,
  [path.join(packageRoot, 'bin', 'farmslot-skills.mjs'), 'list'],
  {
    cwd: packageRoot,
    encoding: 'utf8',
  },
);
assert.equal(list.status, 0, list.stderr || list.stdout);
assert.match(list.stdout, /recipe-cook/);
assert.match(list.stdout, /\boperator-learn\b/);

// Every CommonJS library subpath gives ESM importers the names require() returns.
const exportCheck = spawnSync(
  process.execPath,
  [path.resolve(packageRoot, '../../scripts/quality/check-cjs-esm-exports.mjs'), packageRoot],
  { encoding: 'utf8' },
);
assert.equal(exportCheck.status, 0, exportCheck.stderr || exportCheck.stdout);

// Tarball allowlist must ship worked HTML examples linked from farmslot-drop/SKILL.md
// without mutating dist/ via `yarn pack` (whose `prepack` hook rebuilds dist/).
const filePatterns = Array.isArray(packageJson.files) ? packageJson.files : [];
assert.ok(filePatterns.includes('skills/**/*.md'));
assert.ok(filePatterns.includes('skills/**/*.html'));

const matchesAllowlist = (relPosixPath, patterns) =>
  patterns.some((pattern) => path.posix.matchesGlob(relPosixPath, pattern));

const dropSkillMd = fs.readFileSync(
  path.join(packageRoot, 'skills', 'farmslot-drop', 'SKILL.md'),
  'utf8',
);
const linkedExamples = [
  ...new Set([...dropSkillMd.matchAll(/\((examples\/[^)\s]+\.html)\)/g)].map((m) => m[1])),
];
assert.ok(linkedExamples.length >= 4, 'expected at least 4 linked HTML examples in SKILL.md');
assert.ok(
  matchesAllowlist('skills/farmslot-drop/SKILL.md', filePatterns),
  'package.json files missing farmslot-drop SKILL.md',
);

const patternsWithoutHtml = filePatterns.filter((pattern) => pattern !== 'skills/**/*.html');
for (const relExample of linkedExamples) {
  const relPosixPath = `skills/farmslot-drop/${relExample}`;
  assert.ok(
    fs.existsSync(path.join(packageRoot, relPosixPath)),
    `linked example missing on disk: ${relPosixPath}`,
  );
  assert.ok(
    matchesAllowlist(relPosixPath, filePatterns),
    `package.json files allowlist excludes linked example: ${relPosixPath}`,
  );
  assert.equal(
    matchesAllowlist(relPosixPath, patternsWithoutHtml),
    false,
    `break-path: ${relPosixPath} must require skills/**/*.html in package.json files`,
  );
}

process.stdout.write('package-exports tests: ok\n');
