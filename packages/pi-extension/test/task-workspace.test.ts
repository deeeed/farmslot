import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  buildTaskAnchor,
  discoverTaskDirs,
  expandTildePath,
  inspectTaskWorkspace,
  isOperatorExplicitTaskSource,
  isTrustedTaskDirResolution,
  latestTaskDir,
  MAX_TASK_ANCHOR_BYTES,
  parseChecklistMarkdown,
  resolveTaskDir,
  signalFileForChecklist,
  truncateUtf8ToBytes,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('task workspace inspection and compaction anchor', () => {
  it('returns null outside a Farmslot task workspace (including empty .task or lone mark file)', () => {
    const dir = makeTempDir('pi-ext-no-task-');
    assert.equal(resolveTaskDir(dir, {}), null);
    assert.equal(inspectTaskWorkspace(dir, {}), null);

    // An empty .task directory or one containing only an untrusted mark script is ignored.
    const dotTask = path.join(dir, '.task');
    fs.mkdirSync(dotTask);
    assert.equal(inspectTaskWorkspace(dir, {}), null);
    fs.writeFileSync(path.join(dotTask, 'mark'), '#!/bin/sh\necho pwn\n', { mode: 0o755 });
    assert.equal(inspectTaskWorkspace(dir, {}), null);
  });

  it('reads .task/ in cwd including TASK.md, CHECKLIST.md, SIGNAL.json, and ./mark', () => {
    const repoDir = makeTempDir('pi-ext-dot-task-');
    const taskDir = path.join(repoDir, '.task');
    fs.mkdirSync(taskDir);

    fs.writeFileSync(
      path.join(taskDir, 'TASK.md'),
      [
        '# Fix retry backoff on flaky socket',
        'Ticket: DEMO-42',
        'Branch: fix/socket-backoff',
        '',
        '## Acceptance Criteria',
        '- [ ] Informational AC box should not be counted as checklist step',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      [
        '## Phase 1: Reproduce',
        '- [x] 1. Run failing test',
        '## Phase 2: Implement',
        '- [ ] 2. Add exponential backoff',
        '- [ ] 3. Add unit test',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(taskDir, 'SIGNAL.json'),
      JSON.stringify({
        status: 'running',
        step: 1,
        reason: 'Reproduced timeout on attempt 2',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(taskDir, 'mark'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const snapshot = inspectTaskWorkspace(repoDir, {});
    assert.ok(snapshot);
    assert.equal(snapshot.taskDirSource, 'cwd-dot-task');
    assert.equal(snapshot.title, 'Fix retry backoff on flaky socket');
    assert.equal(snapshot.checklistFile, 'CHECKLIST.md');
    assert.equal(snapshot.checklistError, null);
    assert.equal(snapshot.completedSteps, 1);
    assert.equal(snapshot.totalSteps, 3);
    assert.equal(snapshot.activePhase, 'Phase 2: Implement');
    assert.deepEqual(snapshot.activeStep, {
      number: 2,
      label: 'Add exponential backoff',
      phase: 'Phase 2: Implement',
    });
    assert.equal(snapshot.signal?.status, 'running');
    assert.equal(snapshot.markPath, path.join(taskDir, 'mark'));

    const anchor = buildTaskAnchor(snapshot);
    assert.ok(Buffer.byteLength(anchor, 'utf8') < 2048);
    assert.match(anchor, /Fix retry backoff on flaky socket/);
    assert.match(anchor, /checklist=1\/3/);
    assert.match(anchor, /Phase 2: Implement/);
    assert.match(anchor, /#2 Add exponential backoff/);
    assert.match(anchor, /farmslot_mark/);
  });

  it('prefers FARMSLOT_TASK_DIR and reads progress.json when checklist markdown is absent', () => {
    const cwd = makeTempDir('pi-ext-cwd-');
    const externalTaskDir = makeTempDir('pi-ext-env-task-');

    fs.writeFileSync(
      path.join(externalTaskDir, 'progress.json'),
      JSON.stringify({
        title: 'Bench task alpha',
        status: 'in_progress',
        phase: 'Verification',
        step: 'run-suite',
        completedSteps: 2,
        totalSteps: 4,
        summary: 'Core patch landed; verifying edge cases',
      }),
      'utf8',
    );

    const snapshot = inspectTaskWorkspace(cwd, { FARMSLOT_TASK_DIR: externalTaskDir });
    assert.ok(snapshot);
    assert.equal(snapshot.taskDirSource, 'env-task-dir');
    assert.equal(snapshot.title, 'Bench task alpha');
    assert.equal(snapshot.completedSteps, 2);
    assert.equal(snapshot.totalSteps, 4);
    assert.equal(snapshot.activePhase, 'Verification');
    assert.equal(snapshot.activeStep?.label, 'run-suite');
    assert.match(snapshot.markInvocationHint, /farmslot-agent mark/);
  });

  it('derives role-scoped signal files matching mark and refuses silent fallback on corrupt/missing role target', () => {
    assert.equal(signalFileForChecklist('CHECKLIST.md'), 'SIGNAL.json');
    assert.equal(signalFileForChecklist('TASK.md'), 'SIGNAL.json');
    assert.equal(signalFileForChecklist('REVIEW.md'), 'REVIEW-SIGNAL.json');

    const cwd = makeTempDir('pi-ext-target-');
    const taskDir = path.join(cwd, '.task');
    fs.mkdirSync(taskDir);

    // Worker checklist + signal exist alongside role manifest omitting `signal`.
    fs.writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '## Worker\n- [ ] 1. Worker step\n');
    fs.writeFileSync(path.join(taskDir, 'SIGNAL.json'), JSON.stringify({ status: 'complete' }));
    fs.writeFileSync(
      path.join(taskDir, 'checklist-target.json'),
      JSON.stringify({ checklist: 'REVIEW.md' }),
      'utf8',
    );
    fs.writeFileSync(path.join(taskDir, 'REVIEW.md'), '## Review\n- [ ] 1. Inspect diff\n', 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'REVIEW-SIGNAL.json'),
      JSON.stringify({ status: 'running', role: 'reviewer' }),
      'utf8',
    );

    const snapshot = inspectTaskWorkspace(cwd, {});
    assert.ok(snapshot);
    assert.equal(snapshot.checklistFile, 'REVIEW.md');
    assert.equal(snapshot.signal?.file, 'REVIEW-SIGNAL.json');
    assert.equal(snapshot.signal?.role, 'reviewer');
    assert.equal(snapshot.signal?.status, 'running');

    // Missing role checklist declared in manifest reports checklistError instead of falling back to CHECKLIST.md.
    fs.rmSync(path.join(taskDir, 'REVIEW.md'));
    const missingRole = inspectTaskWorkspace(cwd, {});
    assert.ok(missingRole);
    assert.match(missingRole.checklistError ?? '', /REVIEW\.md.*missing or unreadable/);
    assert.equal(missingRole.totalSteps, 0);

    // Path traversal in checklist-target.json reports an error and blocks reading outside taskDir.
    fs.writeFileSync(
      path.join(taskDir, 'checklist-target.json'),
      JSON.stringify({ checklist: '../../etc/passwd', signal: '../escape.json' }),
      'utf8',
    );
    const traversalSnapshot = inspectTaskWorkspace(cwd, {});
    assert.ok(traversalSnapshot);
    assert.match(traversalSnapshot.checklistError ?? '', /outside taskDir/);
    assert.equal(traversalSnapshot.signal, null);

    // Corrupt checklist-target.json reports an error instead of silently falling back to worker CHECKLIST.md.
    fs.writeFileSync(path.join(taskDir, 'checklist-target.json'), '{not-json', 'utf8');
    const corruptSnapshot = inspectTaskWorkspace(cwd, {});
    assert.ok(corruptSnapshot);
    assert.match(corruptSnapshot.checklistError ?? '', /could not be parsed/);
    assert.equal(corruptSnapshot.totalSteps, 0);

    // When CHECKLIST.md exists with 0 boxes, do NOT fall through to numbered checkboxes in TASK.md.
    fs.rmSync(path.join(taskDir, 'checklist-target.json'));
    fs.writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '## Empty checklist\nNo boxes yet.\n');
    fs.writeFileSync(
      path.join(taskDir, 'TASK.md'),
      '# Title\n## Steps\n- [ ] 1. Should not leak from TASK.md\n',
    );
    const emptyChecklistSnapshot = inspectTaskWorkspace(cwd, {});
    assert.ok(emptyChecklistSnapshot);
    assert.equal(emptyChecklistSnapshot.checklistFile, 'CHECKLIST.md');
    assert.equal(emptyChecklistSnapshot.totalSteps, 0);
  });

  it('skips fenced code blocks, <details> blocks, and informational sections when parsing checkboxes', () => {
    const markdown = [
      '## Acceptance Criteria',
      '- [ ] Not a step',
      '## Implementation',
      '<details>',
      '- [ ] Hidden inside details',
      '</details>',
      '```markdown',
      '- [ ] Hidden inside fence',
      '```',
      '- [x] 1. Real step one',
      '- [ ] 2. Real step two',
    ].join('\n');

    const steps = parseChecklistMarkdown(markdown);
    assert.equal(steps.length, 2);
    assert.equal(steps[0].label, 'Real step one');
    assert.equal(steps[0].checked, true);
    assert.equal(steps[1].label, 'Real step two');
    assert.equal(steps[1].checked, false);
  });

  it('strictly bounds anchor output under 2 KB UTF-8 even with huge multibyte files', () => {
    const cwd = makeTempDir('pi-ext-huge-');
    const taskDir = path.join(cwd, '.task');
    fs.mkdirSync(taskDir);

    const hugeLine = '🚀日本語テスト '.repeat(400);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), `# ${hugeLine}\n${hugeLine}\n`, 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      `## ${hugeLine}\n- [ ] 1. ${hugeLine}\n- [ ] 2. ${hugeLine}\n`,
      'utf8',
    );

    const snapshot = inspectTaskWorkspace(cwd, {});
    assert.ok(snapshot);
    const anchor = buildTaskAnchor(snapshot);
    assert.ok(Buffer.byteLength(anchor, 'utf8') <= MAX_TASK_ANCHOR_BYTES);
    assert.ok(Buffer.byteLength(anchor, 'utf8') < 2048);

    const tiny = truncateUtf8ToBytes('こんにちは世界'.repeat(50), 64);
    assert.ok(Buffer.byteLength(tiny, 'utf8') <= 64);
    assert.ok(!tiny.includes('\uFFFD'));
  });

  it('discovers MetaMask-style temp/tasks/<flow>/<slug>-<stamp> and recipe-cook dirs, ranks by mtime/signal/codepoint, and ignores artifacts and symlinks', () => {
    const repo = makeTempDir('pi-ext-temp-tasks-');
    const outsideTask = makeTempDir('pi-ext-symlink-target-');
    fs.writeFileSync(path.join(outsideTask, 'TASK.md'), '# Outside symlink target\n', 'utf8');
    fs.writeFileSync(path.join(outsideTask, 'SIGNAL.json'), JSON.stringify({ status: 'running' }));
    fs.utimesSync(path.join(outsideTask, 'SIGNAL.json'), new Date(9_000_000), new Date(9_000_000));

    const olderTask = path.join(repo, 'temp', 'tasks', 'fix', 'tat-4800-20261201');
    const newerTask = path.join(repo, 'temp', 'tasks', 'fix', 'tat-4865-20261204');
    const recipeTask = path.join(repo, 'temp', 'tasks', 'recipe-cook', '20261204-swap-smoke');
    const depth4Task = path.join(repo, 'temp', 'tasks', 'a', 'b', 'c', 'too-deep');
    fs.mkdirSync(olderTask, { recursive: true });
    fs.mkdirSync(newerTask, { recursive: true });
    fs.mkdirSync(recipeTask, { recursive: true });
    fs.mkdirSync(depth4Task, { recursive: true });

    // Create mirrored artifacts inside olderTask with a much newer mtime — must NEVER be mistaken for a task!
    const artifactsDir = path.join(olderTask, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(artifactsDir, 'TASK.md'), '# Mirrored artifact\n', 'utf8');
    fs.writeFileSync(
      path.join(artifactsDir, 'SIGNAL.json'),
      JSON.stringify({ status: 'complete' }),
    );
    fs.utimesSync(path.join(artifactsDir, 'SIGNAL.json'), new Date(8_000_000), new Date(8_000_000));

    // Symlink inside temp/tasks pointing to an external fresher task — must NEVER be followed!
    fs.symlinkSync(outsideTask, path.join(repo, 'temp', 'tasks', 'fix', 'symlinked-task'));

    fs.writeFileSync(path.join(olderTask, 'TASK.md'), '# Older task\n', 'utf8');
    fs.writeFileSync(path.join(olderTask, 'SIGNAL.json'), JSON.stringify({ status: 'complete' }));
    fs.utimesSync(path.join(olderTask, 'TASK.md'), new Date(1_000_000), new Date(1_000_000));
    fs.utimesSync(path.join(olderTask, 'SIGNAL.json'), new Date(1_000_000), new Date(1_000_000));

    fs.writeFileSync(path.join(newerTask, 'TASK.md'), '# TAT-4865 fix\n', 'utf8');
    fs.writeFileSync(
      path.join(newerTask, 'CHECKLIST.md'),
      '## Fix\n- [x] 1. Reproduce\n- [ ] 2. Patch\n',
      'utf8',
    );
    fs.writeFileSync(path.join(newerTask, 'SIGNAL.json'), JSON.stringify({ status: 'running' }));
    fs.utimesSync(path.join(newerTask, 'TASK.md'), new Date(2_000_000), new Date(2_000_000));
    fs.utimesSync(path.join(newerTask, 'CHECKLIST.md'), new Date(2_000_000), new Date(2_000_000));
    fs.utimesSync(path.join(newerTask, 'SIGNAL.json'), new Date(3_000_000), new Date(3_000_000));

    // Recipe-cook task without SIGNAL.json at equal mtime (3_000_000) — signalled task must win tie-break.
    fs.writeFileSync(path.join(recipeTask, 'TASK.md'), '# Recipe cook task\n', 'utf8');
    fs.utimesSync(path.join(recipeTask, 'TASK.md'), new Date(3_000_000), new Date(3_000_000));

    // Depth-4 task with huge mtime must be ignored because search depth is 3.
    fs.writeFileSync(path.join(depth4Task, 'TASK.md'), '# Too deep\n', 'utf8');
    fs.utimesSync(path.join(depth4Task, 'TASK.md'), new Date(9_500_000), new Date(9_500_000));

    const discovered = discoverTaskDirs(path.join(repo, 'temp', 'tasks'));
    assert.deepEqual(
      discovered.map((entry) => entry.dir).sort(),
      [olderTask, newerTask, recipeTask].sort(),
    );
    assert.equal(latestTaskDir(path.join(repo, 'temp', 'tasks')), newerTask);

    const snapshot = inspectTaskWorkspace(repo, {});
    assert.ok(snapshot);
    assert.equal(snapshot.taskDir, newerTask);
    assert.equal(snapshot.taskDirSource, 'cwd-temp-tasks');
    assert.equal(snapshot.title, 'TAT-4865 fix');
    assert.equal(snapshot.completedSteps, 1);
    assert.equal(snapshot.totalSteps, 2);

    // When recipe-cook checklist is updated later, it wins even without SIGNAL.json.
    fs.utimesSync(path.join(recipeTask, 'TASK.md'), new Date(4_000_000), new Date(4_000_000));
    const recipeResolved = resolveTaskDir(repo, {});
    assert.deepEqual(recipeResolved, {
      taskDir: recipeTask,
      source: 'cwd-temp-tasks',
      resolutionMode: 'discovered',
    });

    // Code-point tie-break: 'B-task' < 'a-task' in UTF-16 code points (unlike en-US localeCompare).
    const tieRoot = makeTempDir('pi-ext-tie-');
    const upperDir = path.join(tieRoot, 'B-task');
    const lowerDir = path.join(tieRoot, 'a-task');
    fs.mkdirSync(upperDir);
    fs.mkdirSync(lowerDir);
    fs.writeFileSync(path.join(upperDir, 'TASK.md'), '# Upper\n', 'utf8');
    fs.writeFileSync(path.join(lowerDir, 'TASK.md'), '# Lower\n', 'utf8');
    fs.utimesSync(path.join(upperDir, 'TASK.md'), new Date(5_000_000), new Date(5_000_000));
    fs.utimesSync(path.join(lowerDir, 'TASK.md'), new Date(5_000_000), new Date(5_000_000));
    assert.equal(latestTaskDir(tieRoot), upperDir);
  });

  it('supports trusted project.json task_dir discovery while rejecting traversal, symlinks, and untrusted checkouts', () => {
    const repo = makeTempDir('pi-ext-proj-cfg-');
    const outside = makeTempDir('pi-ext-proj-outside-');
    fs.writeFileSync(path.join(outside, 'TASK.md'), '# Escaped task\n', 'utf8');

    const customTask = path.join(repo, 'custom', 'work', 'fix', 'issue-99');
    fs.mkdirSync(customTask, { recursive: true });
    fs.writeFileSync(path.join(customTask, 'TASK.md'), '# Custom root task\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'project.json'),
      JSON.stringify({ task_dir: 'custom/work' }),
      'utf8',
    );

    // Trusted workspace resolves custom/work via project.json.
    const trusted = resolveTaskDir(repo, {}, { projectTrusted: true });
    assert.deepEqual(trusted, {
      taskDir: customTask,
      source: 'project-config-task-dir',
      resolutionMode: 'discovered',
    });
    assert.equal(isOperatorExplicitTaskSource('project-config-task-dir'), false);
    assert.equal(isTrustedTaskDirResolution(trusted!, false), false);
    assert.equal(isTrustedTaskDirResolution(trusted!, true), true);

    // Untrusted workspace refuses project.json and temp/tasks discovery.
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: false }), null);

    // .farmslot/project.json takes precedence over root project.json and supports camelCase taskDir.
    const dotFarmslotDir = path.join(repo, '.farmslot');
    const preferredTask = path.join(repo, 'alt', 'tasks', 'run-1');
    fs.mkdirSync(dotFarmslotDir, { recursive: true });
    fs.mkdirSync(preferredTask, { recursive: true });
    fs.writeFileSync(path.join(preferredTask, 'TASK.md'), '# Preferred config task\n', 'utf8');
    fs.writeFileSync(
      path.join(dotFarmslotDir, 'project.json'),
      JSON.stringify({ taskDir: 'alt/tasks' }),
      'utf8',
    );
    assert.deepEqual(resolveTaskDir(repo, {}, { projectTrusted: true }), {
      taskDir: preferredTask,
      source: 'project-config-task-dir',
      resolutionMode: 'discovered',
    });

    // Reject path traversal outside cwd (`../escape`) and absolute paths.
    const relEscape = path.relative(repo, outside);
    fs.writeFileSync(
      path.join(dotFarmslotDir, 'project.json'),
      JSON.stringify({ task_dir: relEscape }),
      'utf8',
    );
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: true }), null);

    fs.writeFileSync(
      path.join(dotFarmslotDir, 'project.json'),
      JSON.stringify({ task_dir: outside }),
      'utf8',
    );
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: true }), null);

    // Reject symlinked task_dir inside cwd pointing outside.
    fs.symlinkSync(outside, path.join(repo, 'symlink-work'));
    fs.writeFileSync(
      path.join(dotFarmslotDir, 'project.json'),
      JSON.stringify({ task_dir: 'symlink-work' }),
      'utf8',
    );
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: true }), null);
  });

  it('enforces full override precedence across command, flags, env vars, multi-root lists, and tasks-root walking', () => {
    const repo = makeTempDir('pi-ext-precedence-');

    const cmdTask = path.join(repo, 'roots', 'cmd', 'flow', 't1');
    const flagTask = path.join(repo, 'roots', 'flag', 'flow', 't2');
    const envFarmslotRoot = path.join(repo, 'roots', 'env-fs');
    const envFarmslotTask = path.join(envFarmslotRoot, 'fix', 't3');
    const envTaskDir = path.join(repo, 'roots', 'task-dir');
    const envTaskFileDir = path.join(repo, 'roots', 'task-file');
    const flagRootA = path.join(repo, 'roots', 'flag-root-a', 't4');
    const flagRootB = path.join(repo, 'roots', 'flag-root-b', 't5');
    const envRootA = path.join(repo, 'roots', 'env-root-a', 't6');
    const envRootB = path.join(repo, 'roots', 'env-root-b', 't7');
    const dotFarmslotTasks = path.join(repo, '.farmslot', 'tasks', 'fix', 't8');

    for (const dir of [
      cmdTask,
      flagTask,
      envFarmslotTask,
      envTaskDir,
      envTaskFileDir,
      flagRootA,
      flagRootB,
      envRootA,
      envRootB,
      dotFarmslotTasks,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'TASK.md'), `# Task ${path.basename(dir)}\n`, 'utf8');
    }

    fs.utimesSync(path.join(flagRootA, 'TASK.md'), new Date(1_000_000), new Date(1_000_000));
    fs.utimesSync(path.join(flagRootB, 'TASK.md'), new Date(2_000_000), new Date(2_000_000));
    fs.utimesSync(path.join(envRootA, 'TASK.md'), new Date(1_000_000), new Date(1_000_000));
    fs.utimesSync(path.join(envRootB, 'TASK.md'), new Date(3_000_000), new Date(3_000_000));

    // 1. Direct exact commandTaskDir bypasses project trust; walking a root via commandTaskDir requires trust.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASK_DIR: envFarmslotRoot, TASK_DIR: envTaskDir },
        {
          commandTaskDir: cmdTask,
          flagTaskDir: flagTask,
          flagTasksRoot: 'roots/flag-root-a,roots/flag-root-b',
          projectTrusted: false,
        },
      ),
      { taskDir: cmdTask, source: 'command-task-dir', resolutionMode: 'direct' },
    );
    assert.equal(
      resolveTaskDir(repo, {}, { commandTaskDir: 'roots/cmd', projectTrusted: false }),
      null,
    );
    assert.deepEqual(
      resolveTaskDir(repo, {}, { commandTaskDir: 'roots/cmd', projectTrusted: true }),
      { taskDir: cmdTask, source: 'command-task-dir', resolutionMode: 'discovered' },
    );

    // 2. Direct exact flagTaskDir bypasses project trust; walking a root via flagTaskDir requires trust.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASK_DIR: envFarmslotRoot, TASK_DIR: envTaskDir },
        { flagTaskDir: flagTask, projectTrusted: false },
      ),
      { taskDir: flagTask, source: 'flag-task-dir', resolutionMode: 'direct' },
    );
    assert.equal(
      resolveTaskDir(repo, {}, { flagTaskDir: 'roots/flag', projectTrusted: false }),
      null,
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASK_DIR: envFarmslotRoot, TASK_DIR: envTaskDir },
        { flagTaskDir: 'roots/flag', projectTrusted: true },
      ),
      { taskDir: flagTask, source: 'flag-task-dir', resolutionMode: 'discovered' },
    );

    // 3. Direct FARMSLOT_TASK_DIR bypasses trust; walking FARMSLOT_TASK_DIR root requires trust.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASK_DIR: envFarmslotTask, TASK_DIR: envTaskDir },
        { projectTrusted: false },
      ),
      { taskDir: envFarmslotTask, source: 'env-task-dir', resolutionMode: 'direct' },
    );
    assert.equal(
      resolveTaskDir(repo, { FARMSLOT_TASK_DIR: envFarmslotRoot }, { projectTrusted: false }),
      null,
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASK_DIR: envFarmslotRoot, TASK_DIR: envTaskDir },
        { projectTrusted: true },
      ),
      { taskDir: envFarmslotTask, source: 'env-task-dir', resolutionMode: 'discovered' },
    );

    // 4. Generic TASK_DIR uses distinct source, requires trust, never walks, and falls through if invalid.
    assert.equal(resolveTaskDir(repo, { TASK_DIR: envTaskDir }, { projectTrusted: false }), null);
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { TASK_DIR: envTaskDir, FARMSLOT_TASK_FILE: path.join(envTaskFileDir, 'TASK.md') },
        { projectTrusted: true },
      ),
      { taskDir: envTaskDir, source: 'env-generic-task-dir', resolutionMode: 'direct' },
    );
    // Nonexistent TASK_DIR or root-only TASK_DIR (e.g. $HOME / tasks root) falls through cleanly without walking.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        {
          TASK_DIR: '/nonexistent/make/dir',
          FARMSLOT_TASK_FILE: path.join(envTaskFileDir, 'TASK.md'),
        },
        { projectTrusted: true },
      ),
      { taskDir: envTaskFileDir, source: 'env-task-file', resolutionMode: 'direct' },
    );
    assert.deepEqual(
      resolveTaskDir(repo, { TASK_DIR: envFarmslotRoot }, { projectTrusted: true }),
      { taskDir: dotFarmslotTasks, source: 'cwd-discovered', resolutionMode: 'discovered' },
    );

    // 5. FARMSLOT_TASK_FILE bypasses trust and wins over tasks roots.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        {
          FARMSLOT_TASK_FILE: path.join(envTaskFileDir, 'TASK.md'),
          FARMSLOT_TASKS_ROOT: 'roots/env-root-a,roots/env-root-b',
        },
        { projectTrusted: false },
      ),
      { taskDir: envTaskFileDir, source: 'env-task-file', resolutionMode: 'direct' },
    );

    // 6. --farmslot-tasks-root and FARMSLOT_TASKS_ROOT NEVER bypass project trust, and pick freshest when trusted.
    assert.equal(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASKS_ROOT: 'roots/env-root-a,roots/env-root-b' },
        {
          flagTasksRoot: `roots/flag-root-a${path.delimiter}roots/flag-root-b`,
          projectTrusted: false,
        },
      ),
      null,
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASKS_ROOT: 'roots/env-root-a,roots/env-root-b' },
        {
          flagTasksRoot: `roots/flag-root-a${path.delimiter}roots/flag-root-b`,
          projectTrusted: true,
        },
      ),
      { taskDir: flagRootB, source: 'flag-tasks-root', resolutionMode: 'discovered' },
    );

    // 7. FARMSLOT_TASKS_ROOT picks freshest across comma-delimited roots when trusted, refused when untrusted.
    assert.equal(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASKS_ROOT: 'roots/env-root-a,roots/env-root-b' },
        { projectTrusted: false },
      ),
      null,
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { FARMSLOT_TASKS_ROOT: 'roots/env-root-a,roots/env-root-b' },
        { projectTrusted: true },
      ),
      { taskDir: envRootB, source: 'env-tasks-root', resolutionMode: 'discovered' },
    );

    // 8. .farmslot/tasks default candidate discovered when trusted, refused when untrusted.
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: false }), null);
    assert.deepEqual(resolveTaskDir(repo, {}, { projectTrusted: true }), {
      taskDir: dotFarmslotTasks,
      source: 'cwd-discovered',
      resolutionMode: 'discovered',
    });
  });

  it('preserves trusted symlinked .task and explicit symlinked marker files under FARMSLOT_TASK_DIR', () => {
    const repo = makeTempDir('pi-ext-sym-repo-');
    const managedTask = makeTempDir('pi-ext-managed-task-');
    fs.writeFileSync(path.join(managedTask, 'TASK.md'), '# Managed symlinked .task\n', 'utf8');
    fs.symlinkSync(managedTask, path.join(repo, '.task'));

    // Untrusted checkout refuses symlinked .task.
    assert.equal(resolveTaskDir(repo, {}, { projectTrusted: false }), null);

    // Trusted checkout preserves top-level symlinked .task.
    const trustedSnap = inspectTaskWorkspace(repo, {}, { projectTrusted: true });
    assert.ok(trustedSnap);
    assert.equal(trustedSnap.taskDir, path.join(repo, '.task'));
    assert.equal(trustedSnap.taskDirSource, 'cwd-dot-task');
    assert.equal(trustedSnap.title, 'Managed symlinked .task');

    // Explicit FARMSLOT_TASK_DIR with a symlinked TASK.md marker file works (even before trust).
    const explicitDir = makeTempDir('pi-ext-sym-marker-');
    const realTaskMd = path.join(managedTask, 'real-task.md');
    fs.writeFileSync(realTaskMd, '# Symlinked TASK.md marker\n', 'utf8');
    fs.symlinkSync(realTaskMd, path.join(explicitDir, 'TASK.md'));

    const explicitSnap = inspectTaskWorkspace(
      repo,
      { FARMSLOT_TASK_DIR: explicitDir },
      { projectTrusted: false },
    );
    assert.ok(explicitSnap);
    assert.equal(explicitSnap.taskDir, explicitDir);
    assert.equal(explicitSnap.taskDirSource, 'env-task-dir');
    assert.equal(explicitSnap.taskDirResolutionMode, 'direct');
    assert.equal(explicitSnap.title, 'Symlinked TASK.md marker');
  });

  it('does not let a stray root progress.json hide newer nested tasks while still ignoring flat .task/artifacts mirrors', () => {
    const repo = makeTempDir('pi-ext-stray-root-');
    const tasksRoot = path.join(repo, 'temp', 'tasks');
    const nestedTask = path.join(tasksRoot, 'fix', 'tat-4865');
    fs.mkdirSync(nestedTask, { recursive: true });

    // Stray progress.json sitting at temp/tasks root with an older timestamp.
    const strayProgress = path.join(tasksRoot, 'progress.json');
    fs.writeFileSync(strayProgress, JSON.stringify({ title: 'Stale stray root' }), 'utf8');
    fs.utimesSync(strayProgress, new Date(1_000_000), new Date(1_000_000));

    // Real nested task with newer TASK.md & SIGNAL.json.
    fs.writeFileSync(path.join(nestedTask, 'TASK.md'), '# TAT-4865 Real Task\n', 'utf8');
    fs.writeFileSync(path.join(nestedTask, 'SIGNAL.json'), JSON.stringify({ status: 'running' }));
    fs.utimesSync(path.join(nestedTask, 'TASK.md'), new Date(2_000_000), new Date(2_000_000));
    fs.utimesSync(path.join(nestedTask, 'SIGNAL.json'), new Date(3_000_000), new Date(3_000_000));

    const resolved = resolveTaskDir(repo, {}, { projectTrusted: true });
    assert.deepEqual(resolved, {
      taskDir: nestedTask,
      source: 'cwd-temp-tasks',
      resolutionMode: 'discovered',
    });

    // Verify flat .task/ with a newer mirrored .task/artifacts/SIGNAL.json still selects .task/ itself!
    const flatRepo = makeTempDir('pi-ext-flat-artifacts-');
    const dotTask = path.join(flatRepo, '.task');
    const dotTaskArtifacts = path.join(dotTask, 'artifacts');
    fs.mkdirSync(dotTaskArtifacts, { recursive: true });
    fs.writeFileSync(path.join(dotTask, 'TASK.md'), '# Flat Task\n', 'utf8');
    fs.utimesSync(path.join(dotTask, 'TASK.md'), new Date(1_000_000), new Date(1_000_000));
    fs.writeFileSync(
      path.join(dotTaskArtifacts, 'SIGNAL.json'),
      JSON.stringify({ status: 'complete' }),
    );
    fs.utimesSync(
      path.join(dotTaskArtifacts, 'SIGNAL.json'),
      new Date(9_000_000),
      new Date(9_000_000),
    );

    assert.deepEqual(resolveTaskDir(flatRepo, {}, { projectTrusted: true }), {
      taskDir: dotTask,
      source: 'cwd-dot-task',
      resolutionMode: 'discovered',
    });
  });

  it('expands ~/ tilde paths and preserves literal POSIX directory names containing commas in task root lists', () => {
    const fakeHome = makeTempDir('pi-ext-home-');
    const repo = makeTempDir('pi-ext-tilde-comma-');
    const homeTask = path.join(fakeHome, 'tasks', 'home-run');
    const commaRoot = path.join(repo, 'my,dir');
    const commaTask = path.join(commaRoot, 'fix', 'comma-task');
    fs.mkdirSync(homeTask, { recursive: true });
    fs.mkdirSync(commaTask, { recursive: true });
    fs.writeFileSync(path.join(homeTask, 'TASK.md'), '# Home Tilde Task\n', 'utf8');
    fs.writeFileSync(path.join(commaTask, 'TASK.md'), '# Comma Dir Task\n', 'utf8');

    assert.equal(expandTildePath('~/tasks/home-run', { HOME: fakeHome }), homeTask);
    assert.equal(expandTildePath('~', { HOME: fakeHome }), fakeHome);

    // ~/ expansion in FARMSLOT_TASK_DIR (direct -> bypasses trust) and --farmslot-task-dir / commandTaskDir.
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { HOME: fakeHome, FARMSLOT_TASK_DIR: '~/tasks/home-run' },
        { projectTrusted: false },
      ),
      { taskDir: homeTask, source: 'env-task-dir', resolutionMode: 'direct' },
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { HOME: fakeHome },
        { flagTaskDir: '~/tasks/home-run', projectTrusted: false },
      ),
      { taskDir: homeTask, source: 'flag-task-dir', resolutionMode: 'direct' },
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { HOME: fakeHome },
        { commandTaskDir: '~/tasks/home-run', projectTrusted: false },
      ),
      { taskDir: homeTask, source: 'command-task-dir', resolutionMode: 'direct' },
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { HOME: fakeHome, FARMSLOT_TASKS_ROOT: '~/tasks' },
        { projectTrusted: true },
      ),
      { taskDir: homeTask, source: 'env-tasks-root', resolutionMode: 'discovered' },
    );

    // Literal directory named `my,dir` is preserved without splitting on `,`.
    assert.deepEqual(
      resolveTaskDir(repo, { FARMSLOT_TASKS_ROOT: 'my,dir' }, { projectTrusted: true }),
      { taskDir: commaTask, source: 'env-tasks-root', resolutionMode: 'discovered' },
    );
    assert.deepEqual(
      resolveTaskDir(
        repo,
        { HOME: fakeHome },
        { flagTasksRoot: `my,dir${path.delimiter}~/nonexistent`, projectTrusted: true },
      ),
      { taskDir: commaTask, source: 'flag-tasks-root', resolutionMode: 'discovered' },
    );
  });
});
