import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { listBundledSkills } from '../bin/farmslot-skills.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(packageRoot, 'bin', 'farmslot-skills.mjs');
const skillPath = path.join(packageRoot, 'skills', 'operator-learn', 'SKILL.md');

function runCli(args, { cwd = packageRoot, bin = cliPath } = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-operator-learn-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('operator-learn is discovered by CLI list, index exports, and README', () => {
  assert.ok(listBundledSkills().includes('operator-learn'));

  const listJson = runCli(['list', '--json']);
  assert.equal(listJson.status, 0, listJson.stderr || listJson.stdout);
  const parsed = JSON.parse(listJson.stdout);
  assert.ok(Array.isArray(parsed) && parsed.includes('operator-learn'));

  const indexSource = readFileSync(path.join(packageRoot, 'src', 'index.ts'), 'utf8');
  assert.match(indexSource, /'operator-learn'/);

  const readme = readFileSync(path.join(packageRoot, 'README.md'), 'utf8');
  assert.match(readme, /\|\s*`operator-learn`\s*\|/);
});

test('operator-learn SKILL.md defines runner-agnostic triage, promotion ladder, and guardrails', () => {
  const content = readFileSync(skillPath, 'utf8');

  assert.match(content, /^---\r?\nname:\s*operator-learn\r?\n/);
  assert.match(content, /compatibility:.*Claude.*Codex.*Gemini.*Cursor.*Pi/);
  assert.match(content, /package:\s*'@farmslot\/skills'/);
  assert.match(content, /allowed-tools:\s*Read Write Edit Bash\(git:\*\) Bash\(farmslot:\*\)/);

  // Promotion ladder rungs 0..4 and core guardrails
  for (const marker of [
    'Rung 0',
    'Rung 1',
    'Rung 2',
    'Rung 3',
    'Rung 4',
    'retro-bulk',
    'AGENTS.md',
    'vars.knowledge_destination',
    'LEARNINGS.md',
    'deletion check',
    'explicit operator approval',
    'runner-private memory',
    'secret manager',
    'redacted receipt',
  ]) {
    assert.ok(
      content.includes(marker),
      `operator-learn/SKILL.md missing required content: ${marker}`,
    );
  }
});

test('operator-learn syncs via link and copy modes and detects copy drift', () => {
  withTempDir((tmp) => {
    const nmScope = path.join(tmp, 'node_modules', '@farmslot');
    mkdirSync(nmScope, { recursive: true });
    symlinkSync(packageRoot, path.join(nmScope, 'skills'), 'dir');
    const localBin = path.join(nmScope, 'skills', 'bin', 'farmslot-skills.mjs');

    const synced = runCli(
      ['sync', '--target', tmp, '--layouts', 'agents,claude', '--include', 'operator-learn'],
      { cwd: tmp, bin: localBin },
    );
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);

    for (const relDir of ['.agents/skills', '.claude/skills']) {
      const dest = path.join(tmp, relDir, 'operator-learn');
      assert.equal(lstatSync(dest).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(dest).replace(/\\/g, '/'),
        '../../node_modules/@farmslot/skills/skills/operator-learn',
      );
      assert.equal(realpathSync(dest), realpathSync(path.dirname(skillPath)));
    }

    const linkCheck = runCli(['check', '--target', tmp, '--json'], { cwd: tmp, bin: localBin });
    assert.equal(linkCheck.status, 0, linkCheck.stderr || linkCheck.stdout);
    const linkReport = JSON.parse(linkCheck.stdout);
    assert.equal(linkReport.ok, true);
    assert.equal(linkReport.checked.length, 2);

    const copied = runCli([
      'install',
      '--mode',
      'copy',
      '--target',
      tmp,
      '--layout',
      'codex',
      '--include',
      'operator-learn',
    ]);
    assert.equal(copied.status, 0, copied.stderr || copied.stdout);
    const copiedSkill = path.join(tmp, '.codex', 'skills', 'operator-learn', 'SKILL.md');
    assert.equal(lstatSync(path.dirname(copiedSkill)).isSymbolicLink(), false);
    assert.ok(existsSync(copiedSkill));

    const copyCheck = runCli(['check', '--target', tmp, '--layout', 'codex', '--json']);
    assert.equal(copyCheck.status, 0, copyCheck.stderr || copyCheck.stdout);

    writeFileSync(copiedSkill, '# drifted copy\n', 'utf8');
    const driftedCheck = runCli(['check', '--target', tmp, '--layout', 'codex', '--json']);
    assert.equal(driftedCheck.status, 1);
    const driftReport = JSON.parse(driftedCheck.stdout);
    assert.equal(driftReport.ok, false);
    assert.equal(driftReport.issues[0].skill, 'operator-learn');
    assert.equal(driftReport.issues[0].status, 'copy-drift');
  });
});
