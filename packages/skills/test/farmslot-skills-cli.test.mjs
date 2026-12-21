import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import './farmslot-drop.test.mjs';

import {
  createSkillSymlink,
  installOrSync,
  listBundledSkills,
  MANIFEST_FILENAME,
  parseArgs,
  resolveLinkTarget,
} from '../bin/farmslot-skills.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(packageRoot, 'bin', 'farmslot-skills.mjs');

function readSourceSkillNames() {
  const src = readFileSync(path.join(packageRoot, 'src', 'index.ts'), 'utf8');
  const match = src.match(/FARMSLOT_SKILL_NAMES\s*=\s*\[([\s\S]*?)\]\s*as const/);
  assert.ok(match, 'src/index.ts must export FARMSLOT_SKILL_NAMES');
  return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

function runCli(args, { cwd = packageRoot, bin = cliPath } = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(match, 'SKILL.md must open with YAML frontmatter');
  const lines = match[1].split(/\r?\n/);
  const result = {};
  let section = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^\s+/.test(line) && section) {
      const nested = line.trim().match(/^([^:]+):\s*(.*)$/);
      if (nested) {
        result[section][nested[1].trim()] = nested[2].trim().replace(/^['"]|['"]$/g, '');
      }
      continue;
    }
    const top = line.match(/^([^:]+):\s*(.*)$/);
    if (!top) continue;
    const key = top[1].trim();
    const val = top[2].trim().replace(/^['"]|['"]$/g, '');
    if (val === '') {
      section = key;
      result[key] = {};
    } else {
      section = null;
      result[key] = val;
    }
  }
  return result;
}

test('bundled skills match FARMSLOT_SKILL_NAMES and have valid public-safe frontmatter', () => {
  const bundled = listBundledSkills();
  assert.deepEqual([...bundled].sort(), [...readSourceSkillNames()].sort());

  const forbiddenPatterns = [
    /\bkeys-run\b/i,
    /\bmm-harness\b/i,
    /\bconsensys\b/i,
    /\bmetamask\b/i,
    /\/Users\/[a-z0-9_-]+/i,
    /\/home\/[a-z0-9_-]+/i,
    /~\/(?:dotfiles|\.learnings)\b/i,
    /\b(macwork|macpro|spark[1-4]|gohan)\.local\b/i,
    /\b192\.168\.\d+\.\d+\b/,
  ];

  for (const skill of bundled) {
    const skillPath = path.join(packageRoot, 'skills', skill, 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');
    const fm = parseFrontmatter(content);
    assert.equal(fm.name, skill, `${skill}/SKILL.md frontmatter name must match dir`);
    assert.ok(fm.description && fm.description.length > 10, `${skill}/SKILL.md needs description`);
    assert.ok(fm.metadata?.package, `${skill}/SKILL.md needs metadata.package`);
    if (
      [
        'project-adopt',
        'task-resume',
        'operator-learn',
        'retro-bulk',
        'worker-template-quality',
      ].includes(skill)
    ) {
      assert.equal(fm.metadata.package, '@farmslot/skills', `${skill}/SKILL.md metadata.package`);
    }

    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(
        content,
        pattern,
        `${skill}/SKILL.md matched forbidden private/personal pattern ${pattern}`,
      );
    }

    const scanNested = (dir, prefix = '') => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanNested(full, rel);
        } else if (entry.isFile() && rel !== 'SKILL.md') {
          const nestedContent = readFileSync(full, 'utf8');
          for (const pattern of forbiddenPatterns) {
            assert.doesNotMatch(
              nestedContent,
              pattern,
              `${skill}/${rel} matched forbidden private/personal pattern ${pattern}`,
            );
          }
        }
      }
    };
    scanNested(path.join(packageRoot, 'skills', skill));
  }

  const readme = readFileSync(path.join(packageRoot, 'README.md'), 'utf8');
  for (const pattern of forbiddenPatterns) {
    assert.doesNotMatch(readme, pattern, `README.md matched forbidden pattern ${pattern}`);
  }
});

test('install copy mode preserves default behavior and supports multi-layout --layouts', () => {
  withTempDir((tmp) => {
    const res = runCli([
      'install',
      '--target',
      tmp,
      '--layouts',
      'agents,claude',
      '--include',
      'packet,task-resume',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);

    for (const relDir of ['.agents/skills', '.claude/skills']) {
      const packetDir = path.join(tmp, relDir, 'packet');
      assert.equal(lstatSync(packetDir).isSymbolicLink(), false);
      assert.ok(existsSync(path.join(packetDir, 'SKILL.md')));
      assert.ok(existsSync(path.join(tmp, relDir, 'task-resume', 'SKILL.md')));
      assert.ok(existsSync(path.join(tmp, relDir, MANIFEST_FILENAME)));
    }

    // Refuses overwrite without --force
    const retry = runCli(['install', '--target', tmp, '--layout', 'agents', '--include', 'packet']);
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /Refusing to overwrite existing skill without --force/);

    // Succeeds with --force
    const forced = runCli([
      'install',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
      '--force',
    ]);
    assert.equal(forced.status, 0, forced.stderr || forced.stdout);
  });
});

test('install --link creates clean relative symlinks into node_modules/@farmslot/skills', () => {
  withTempDir((tmp) => {
    // Simulate a devDependency installation under <repo>/node_modules/@farmslot/skills
    const nmScope = path.join(tmp, 'node_modules', '@farmslot');
    mkdirSync(nmScope, { recursive: true });
    symlinkSync(packageRoot, path.join(nmScope, 'skills'), 'dir');

    const localBin = path.join(nmScope, 'skills', 'bin', 'farmslot-skills.mjs');
    const res = runCli(
      [
        'install',
        '--link',
        '--target',
        tmp,
        '--layouts',
        'agents,claude',
        '--include',
        'project-adopt,retro-bulk',
      ],
      { cwd: tmp, bin: localBin },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);

    for (const relDir of ['.agents/skills', '.claude/skills']) {
      const dest = path.join(tmp, relDir, 'project-adopt');
      assert.equal(lstatSync(dest).isSymbolicLink(), true);
      const linkTarget = readlinkSync(dest).replace(/\\/g, '/');
      assert.equal(linkTarget, '../../node_modules/@farmslot/skills/skills/project-adopt');
      assert.equal(
        realpathSync(dest),
        realpathSync(path.join(packageRoot, 'skills', 'project-adopt')),
      );
    }

    // check passes with zero drift
    const check = runCli(['check', '--target', tmp, '--json'], { cwd: tmp, bin: localBin });
    assert.equal(check.status, 0, check.stderr || check.stdout);
    const parsed = JSON.parse(check.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.layouts, ['agents', 'claude']);
    assert.equal(parsed.checked.length, 4);
  });
});

test('sync verifies symlink targets before replacing or pruning custom replacements', () => {
  withTempDir((tmp) => {
    const synced = runCli([
      'sync',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet,task-resume',
    ]);
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);

    // User replaces managed packet symlink with a custom valid symlink
    const customPacket = path.join(tmp, 'custom-skills', 'packet');
    mkdirSync(customPacket, { recursive: true });
    writeFileSync(path.join(customPacket, 'SKILL.md'), '# custom packet\n', 'utf8');
    const packetDest = path.join(tmp, '.agents', 'skills', 'packet');
    unlinkSync(packetDest);
    symlinkSync(path.relative(path.dirname(packetDest), customPacket), packetDest, 'dir');

    // User replaces managed task-resume symlink with a custom dangling symlink
    const resumeDest = path.join(tmp, '.agents', 'skills', 'task-resume');
    unlinkSync(resumeDest);
    symlinkSync('../../custom-skills/missing-resume', resumeDest, 'dir');

    // sync must NOT overwrite custom valid symlink without --force
    const blocked = runCli(['sync', '--target', tmp, '--layout', 'agents', '--include', 'packet']);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Refusing to overwrite foreign symlink without --force/);
    assert.equal(realpathSync(packetDest), realpathSync(customPacket));

    // sync must NOT prune custom dangling symlink even though manifest listed task-resume
    const otherSync = runCli([
      'sync',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'project-adopt',
    ]);
    assert.equal(otherSync.status, 0, otherSync.stderr || otherSync.stdout);
    assert.equal(lstatSync(resumeDest).isSymbolicLink(), true);
    assert.equal(readlinkSync(resumeDest), '../../custom-skills/missing-resume');
  });
});

test('install --link and sync refuse to overwrite foreign directories or foreign symlinks without --force', () => {
  withTempDir((tmp) => {
    const foreignDir = path.join(tmp, '.agents', 'skills', 'packet');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(path.join(foreignDir, 'SKILL.md'), '# custom packet\n', 'utf8');

    const blocked = runCli([
      'install',
      '--link',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
    ]);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Refusing to overwrite non-symlink path without --force/);
    assert.equal(lstatSync(foreignDir).isSymbolicLink(), false);

    // Foreign symlink protection
    const externalSkill = path.join(tmp, 'my-custom-skills', 'task-resume');
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(path.join(externalSkill, 'SKILL.md'), '# custom\n', 'utf8');
    const foreignLink = path.join(tmp, '.agents', 'skills', 'task-resume');
    symlinkSync(path.relative(path.dirname(foreignLink), externalSkill), foreignLink, 'dir');

    const blockedLink = runCli([
      'sync',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'task-resume',
    ]);
    assert.notEqual(blockedLink.status, 0);
    assert.match(blockedLink.stderr, /Refusing to overwrite foreign symlink without --force/);
    assert.equal(realpathSync(foreignLink), realpathSync(externalSkill));

    // --force replaces both
    const forced = runCli([
      'sync',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet,task-resume',
      '--force',
    ]);
    assert.equal(forced.status, 0, forced.stderr || forced.stdout);
    assert.equal(lstatSync(foreignDir).isSymbolicLink(), true);
    assert.equal(
      realpathSync(foreignLink),
      realpathSync(path.join(packageRoot, 'skills', 'task-resume')),
    );
  });
});

test('sync excludes unrelated skill layouts from default check and prunes only @farmslot/skills dangling symlinks', () => {
  withTempDir((tmp) => {
    // Unrelated user-owned Cursor skill directory
    const customCursor = path.join(tmp, '.cursor', 'skills', 'my-editor-skill');
    mkdirSync(customCursor, { recursive: true });
    writeFileSync(path.join(customCursor, 'SKILL.md'), '# custom\n', 'utf8');

    // Auto-detect: neither .agents nor .claude exists -> defaults to agents
    const first = runCli(['sync', '--target', tmp]);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.ok(existsSync(path.join(tmp, '.agents', 'skills', 'project-adopt', 'SKILL.md')));
    assert.equal(existsSync(path.join(tmp, '.claude')), false);

    // Plain check passes and ignores unrelated .cursor/skills
    const checkWithCursor = runCli(['check', '--target', tmp, '--json']);
    assert.equal(checkWithCursor.status, 0, checkWithCursor.stderr || checkWithCursor.stdout);
    assert.deepEqual(JSON.parse(checkWithCursor.stdout).layouts, ['agents']);

    // Idempotent second run succeeds without --force
    const second = runCli(['sync', '--target', tmp]);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.match(second.stdout, /up to date/);

    // Add .claude dir so auto-detect picks agents + claude
    mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    const both = runCli(['sync', '--target', tmp]);
    assert.equal(both.status, 0, both.stderr || both.stdout);
    assert.ok(existsSync(path.join(tmp, '.claude', 'skills', 'project-adopt', 'SKILL.md')));

    // Plant one dangling @farmslot/skills symlink and one foreign dangling symlink
    const danglingFarmslot = path.join(tmp, '.agents', 'skills', 'removed-skill');
    symlinkSync(
      '../../node_modules/@farmslot/skills/skills/removed-skill',
      danglingFarmslot,
      'dir',
    );
    const danglingForeign = path.join(tmp, '.agents', 'skills', 'my-foreign-broken');
    symlinkSync('../../custom-tools/skills/missing-skill', danglingForeign, 'dir');

    // check detects the dangling @farmslot/skills symlink and ignores the foreign one
    const checkBefore = runCli(['check', '--target', tmp, '--json']);
    assert.equal(checkBefore.status, 1);
    const beforeReport = JSON.parse(checkBefore.stdout);
    assert.equal(beforeReport.ok, false);
    assert.equal(beforeReport.issues.length, 1);
    assert.equal(beforeReport.issues[0].skill, 'removed-skill');
    assert.equal(beforeReport.issues[0].status, 'dangling-symlink');

    // sync prunes only the @farmslot/skills dangling symlink
    const pruned = runCli(['sync', '--target', tmp]);
    assert.equal(pruned.status, 0, pruned.stderr || pruned.stdout);
    assert.match(pruned.stdout, /pruned dangling symlink:.*removed-skill/);
    assert.throws(() => lstatSync(danglingFarmslot));
    assert.equal(lstatSync(danglingForeign).isSymbolicLink(), true);

    // check now passes
    const checkAfter = runCli(['check', '--target', tmp]);
    assert.equal(checkAfter.status, 0, checkAfter.stderr || checkAfter.stdout);
  });

  // package.json farmslot.skills config (link + copy modes)
  withTempDir((tmp) => {
    writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'consumer-repo',
        farmslot: {
          skills: {
            layouts: ['agents', 'cursor'],
            include: ['project-adopt', 'worker-template-quality'],
          },
        },
      }),
      'utf8',
    );
    const synced = runCli(['sync', '--target', tmp]);
    assert.equal(synced.status, 0, synced.stderr || synced.stdout);
    assert.ok(
      existsSync(path.join(tmp, '.agents', 'skills', 'worker-template-quality', 'SKILL.md')),
    );
    assert.ok(existsSync(path.join(tmp, '.cursor', 'skills', 'project-adopt', 'SKILL.md')));
    assert.equal(existsSync(path.join(tmp, '.agents', 'skills', 'packet')), false);

    const checked = runCli(['check', '--target', tmp, '--json']);
    assert.equal(checked.status, 0, checked.stderr || checked.stdout);
    const report = JSON.parse(checked.stdout);
    assert.deepEqual(report.layouts, ['agents', 'cursor']);
    assert.equal(report.checked.length, 4);
  });

  // Copy-mode sync is a no-op when unchanged, and refuses overwrite when modified
  withTempDir((tmp) => {
    writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'copy-consumer',
        farmslot: {
          skills: {
            layouts: ['agents'],
            include: ['packet'],
            mode: 'copy',
          },
        },
      }),
      'utf8',
    );
    const first = runCli(['sync', '--target', tmp]);
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const second = runCli(['sync', '--target', tmp]);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.match(second.stdout, /up to date/);

    writeFileSync(path.join(tmp, '.agents', 'skills', 'packet', 'SKILL.md'), '# edited\n', 'utf8');
    const conflict = runCli(['sync', '--target', tmp]);
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /Refusing to overwrite existing skill without --force/);
  });
});

test('manifest write refuses symlink without --force and never follows symlink target on --force', () => {
  withTempDir((tmp) => {
    const destRoot = path.join(tmp, '.agents', 'skills');
    mkdirSync(destRoot, { recursive: true });
    const sentinel = path.join(tmp, 'sentinel.txt');
    writeFileSync(sentinel, 'do-not-truncate\n', 'utf8');
    const manifestPath = path.join(destRoot, MANIFEST_FILENAME);
    symlinkSync(path.relative(destRoot, sentinel), manifestPath);

    const refused = runCli([
      'install',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
    ]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Refusing to overwrite symlink manifest without --force/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'do-not-truncate\n');
    // Must refuse BEFORE mutating any skills in destRoot
    assert.equal(existsSync(path.join(destRoot, 'packet')), false);

    const forced = runCli([
      'install',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
      '--force',
    ]);
    assert.equal(forced.status, 0, forced.stderr || forced.stdout);
    assert.equal(lstatSync(manifestPath).isSymbolicLink(), false);
    assert.equal(readFileSync(sentinel, 'utf8'), 'do-not-truncate\n');
  });
});

test('failed forced symlink replacement preserves existing skill directory intact', () => {
  withTempDir((tmp) => {
    const dest = path.join(tmp, '.agents', 'skills', 'packet');
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(dest, 'SKILL.md'), '# original-user-copy\n', 'utf8');

    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const args = parseArgs([
      'sync',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
      '--force',
    ]);

    assert.throws(
      () =>
        installOrSync(args, {
          command: 'sync',
          symlinkFn: () => {
            throw eperm;
          },
          log: () => {},
        }),
      /Cannot create symlink.*EPERM/,
    );

    assert.equal(lstatSync(dest).isDirectory(), true);
    assert.equal(readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), '# original-user-copy\n');
  });
});

test('resolveLinkTarget rejects transient package cache paths', () => {
  withTempDir((tmp) => {
    const fakeCacheSkills = path.join(
      tmp,
      'cache',
      '_npx',
      'abc123',
      'node_modules',
      '@farmslot',
      'skills',
      'skills',
    );
    mkdirSync(path.join(fakeCacheSkills, 'packet'), { recursive: true });
    writeFileSync(path.join(fakeCacheSkills, 'packet', 'SKILL.md'), '# packet\n', 'utf8');

    const repoDir = path.join(tmp, 'my-repo');
    const destRoot = path.join(repoDir, '.agents', 'skills');
    mkdirSync(destRoot, { recursive: true });

    assert.throws(
      () => resolveLinkTarget(repoDir, destRoot, 'packet', fakeCacheSkills),
      /Refusing to symlink into transient package cache/,
    );
  });
});

test('check detects copy drift (modified, missing, extra files) and broken symlinks', () => {
  withTempDir((tmp) => {
    // Copy install passes check
    const installed = runCli([
      'install',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet,recipe-cook',
    ]);
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);

    const okCheck = runCli(['check', '--target', tmp, '--layout', 'agents']);
    assert.equal(okCheck.status, 0, okCheck.stderr || okCheck.stdout);
    assert.match(okCheck.stdout, /^OK:/);

    // Introduce modified file, missing file, and extra file
    writeFileSync(path.join(tmp, '.agents', 'skills', 'packet', 'SKILL.md'), '# drifted\n', 'utf8');
    writeFileSync(path.join(tmp, '.agents', 'skills', 'packet', 'EXTRA.md'), 'extra\n', 'utf8');
    rmSync(path.join(tmp, '.agents', 'skills', 'recipe-cook', 'references', 'TASK.md'));

    const failCheck = runCli(['check', '--target', tmp, '--layout', 'agents', '--json']);
    assert.equal(failCheck.status, 1);
    const report = JSON.parse(failCheck.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.issues.length, 2);

    const packetIssue = report.issues.find((i) => i.skill === 'packet');
    assert.equal(packetIssue.status, 'copy-drift');
    assert.match(packetIssue.detail, /modified: SKILL\.md/);
    assert.match(packetIssue.detail, /extra: EXTRA\.md/);

    const cookIssue = report.issues.find((i) => i.skill === 'recipe-cook');
    assert.equal(cookIssue.status, 'copy-drift');
    assert.match(cookIssue.detail, /missing: references\/TASK\.md/);
  });

  // Partial reinstall preserves full check coverage
  withTempDir((tmp) => {
    const full = runCli(['install', '--target', tmp, '--layout', 'agents']);
    assert.equal(full.status, 0, full.stderr || full.stdout);

    // Modify one sibling skill, then partially refresh only 'packet'
    writeFileSync(
      path.join(tmp, '.agents', 'skills', 'task-resume', 'SKILL.md'),
      '# stale copy\n',
      'utf8',
    );
    const partial = runCli([
      'install',
      '--target',
      tmp,
      '--layout',
      'agents',
      '--include',
      'packet',
      '--force',
    ]);
    assert.equal(partial.status, 0, partial.stderr || partial.stdout);

    // check still catches the drifted sibling skill
    const checkAfterPartial = runCli(['check', '--target', tmp, '--json']);
    assert.equal(checkAfterPartial.status, 1);
    const report = JSON.parse(checkAfterPartial.stdout);
    assert.ok(report.issues.some((i) => i.skill === 'task-resume' && i.status === 'copy-drift'));
  });

  // Missing target layout fails check gracefully
  withTempDir((tmp) => {
    const missing = runCli(['check', '--target', tmp, '--layout', 'agents']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /FAIL:/);
    assert.match(missing.stderr, /missing/);
  });
});

test('createSkillSymlink emits clear fallback-to-copy message on EPERM (Windows)', () => {
  const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  assert.throws(
    () =>
      createSkillSymlink(
        '../../node_modules/@farmslot/skills/skills/packet',
        '.agents/skills/packet',
        {
          targetArg: '.',
          layout: 'agents',
          symlinkFn: () => {
            throw eperm;
          },
        },
      ),
    /Cannot create symlink.*EPERM.*install file copies instead: farmslot-skills install --target \. --layout agents/,
  );
});

test('parseArgs and CLI support --mode copy|link aliases and reject conflicting or invalid mode flags', () => {
  assert.equal(parseArgs(['install', '--mode', 'link']).link, true);
  assert.equal(parseArgs(['install', '--mode', 'link']).copy, false);
  assert.equal(parseArgs(['install', '--mode=link']).link, true);
  assert.equal(parseArgs(['sync', '--mode', 'copy']).copy, true);
  assert.equal(parseArgs(['sync', '--mode=copy']).copy, true);
  assert.equal(parseArgs(['install', '--mode', 'copy', '--copy']).copy, true);
  assert.equal(parseArgs(['install', '--mode=link', '--link']).link, true);

  assert.throws(() => parseArgs(['install', '--copy', '--link']), /Cannot combine/);
  assert.throws(() => parseArgs(['install', '--mode', 'copy', '--link']), /Cannot combine/);
  assert.throws(() => parseArgs(['install', '--mode=link', '--copy']), /Cannot combine/);
  assert.throws(() => parseArgs(['install', '--mode', 'copy', '--mode', 'link']), /Cannot combine/);
  assert.throws(
    () => parseArgs(['install', '--mode', 'symlink']),
    /Invalid value for --mode: symlink\. Expected: copy or link/,
  );
  assert.throws(() => parseArgs(['install', '--mode']), /Missing value for --mode/);
  assert.throws(() => parseArgs(['install', '--mode=']), /Missing value for --mode/);

  withTempDir((tmp) => {
    const nmScope = path.join(tmp, 'node_modules', '@farmslot');
    mkdirSync(nmScope, { recursive: true });
    symlinkSync(packageRoot, path.join(nmScope, 'skills'), 'dir');
    const localBin = path.join(nmScope, 'skills', 'bin', 'farmslot-skills.mjs');

    const linked = runCli(
      ['install', '--mode', 'link', '--target', tmp, '--layout', 'agents', '--include', 'packet'],
      { cwd: tmp, bin: localBin },
    );
    assert.equal(linked.status, 0, linked.stderr || linked.stdout);
    assert.equal(lstatSync(path.join(tmp, '.agents', 'skills', 'packet')).isSymbolicLink(), true);

    const copied = runCli(
      ['sync', '--mode=copy', '--target', tmp, '--layout', 'claude', '--include', 'packet'],
      { cwd: tmp, bin: localBin },
    );
    assert.equal(copied.status, 0, copied.stderr || copied.stdout);
    assert.equal(lstatSync(path.join(tmp, '.claude', 'skills', 'packet')).isSymbolicLink(), false);
    assert.ok(existsSync(path.join(tmp, '.claude', 'skills', 'packet', 'SKILL.md')));

    const conflict = runCli(
      ['install', '--mode', 'copy', '--link', '--target', tmp, '--layout', 'agents'],
      { cwd: tmp, bin: localBin },
    );
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /Cannot combine --mode copy and --link/);
  });
});
