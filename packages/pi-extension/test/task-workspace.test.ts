import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  buildTaskAnchor,
  inspectTaskWorkspace,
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
});
