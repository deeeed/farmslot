import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MarkValidationError,
  normalizeMarkToolArgs,
  resolveMarkExecutable,
  runMarkCommand,
  validateAndBuildMarkArgv,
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

describe('farmslot_mark argv validation, trust gates, and shell-injection refusal', () => {
  it('builds validated argv arrays for all supported subcommands and normalizes legacy action calls', () => {
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'start' }), ['start']);
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'resume' }), ['resume']);
    assert.deepEqual(
      validateAndBuildMarkArgv({ subcommand: 'step', step: 3, reason: 'Verified tests' }),
      ['3', '--reason', 'Verified tests'],
    );
    assert.deepEqual(
      validateAndBuildMarkArgv({ subcommand: 'step', step: '4', skip: 'Not applicable' }),
      ['4', '--skip', 'Not applicable'],
    );
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'done', step: 2 }), ['2']);
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'done', markLast: true }), [
      'complete',
      '--mark-last',
    ]);
    assert.deepEqual(
      validateAndBuildMarkArgv({
        subcommand: 'complete',
        markLast: true,
        noReview: true,
        skipLearnings: true,
      }),
      ['complete', '--mark-last', '--no-review', '--skip-learnings'],
    );
    assert.deepEqual(
      validateAndBuildMarkArgv({ subcommand: 'blocked', reason: 'Missing fixture' }),
      ['blocked', '--reason', 'Missing fixture'],
    );
    assert.deepEqual(
      validateAndBuildMarkArgv({
        subcommand: 'no-change',
        reason: 'Already fixed on main',
        alreadyFixed: true,
      }),
      ['no-change', '--reason', 'Already fixed on main', '--already-fixed'],
    );
    assert.deepEqual(
      validateAndBuildMarkArgv({ subcommand: 'wait', who: 'operator-1', reason: 'Need token' }),
      ['wait', '--who', 'operator-1', '--reason', 'Need token'],
    );
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'note', message: 'Check logs' }), [
      'note',
      'Check logs',
    ]);
    assert.deepEqual(
      validateAndBuildMarkArgv({ subcommand: 'note', step: 2, message: 'Retried once' }),
      ['2', '--reason', 'Retried once'],
    );
    assert.deepEqual(validateAndBuildMarkArgv({ subcommand: 'phase', phase: 'Phase 2: Verify' }), [
      'phase',
      'Phase 2: Verify',
    ]);

    // Compatibility shim for observability `{ action }` payloads.
    assert.deepEqual(normalizeMarkToolArgs({ action: '2' }), { subcommand: 'step', step: 2 });
    assert.deepEqual(normalizeMarkToolArgs({ action: 'complete' }), {
      subcommand: 'complete',
      markLast: true,
    });
  });

  it('rejects shell injection, unknown subcommands, option injection, and invalid step values', () => {
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'step; rm -rf /' }),
      MarkValidationError,
    );
    assert.throws(() => validateAndBuildMarkArgv({ subcommand: '$(whoami)' }), MarkValidationError);
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'step', step: '1; touch /tmp/pwn' }),
      MarkValidationError,
    );
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'step', step: 0 }),
      MarkValidationError,
    );
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'step', step: 1, reason: 'a', skip: 'b' }),
      MarkValidationError,
    );
    assert.throws(() => validateAndBuildMarkArgv({ subcommand: 'blocked' }), MarkValidationError);
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'phase', phase: '--evil-flag' }),
      MarkValidationError,
    );
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'phase', phase: 'impl | cat /etc/passwd' }),
      MarkValidationError,
    );
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'wait', who: '--inject' }),
      MarkValidationError,
    );
    assert.throws(
      () => validateAndBuildMarkArgv({ subcommand: 'note', message: 'bad\0nul' }),
      MarkValidationError,
    );
  });

  it('refuses untrusted auto-discovered .task (both local shim and farmslot-agent fallback), untrusted checkout ./mark, and escaping symlinks', () => {
    const repoDir = makeTempDir('pi-ext-mark-untrusted-');
    const outsideDir = makeTempDir('pi-ext-mark-outside-');
    const taskDir = path.join(repoDir, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Untrusted repo\n', 'utf8');

    // Without a local shim, auto-discovered .task in an untrusted checkout MUST also refuse farmslot-agent fallback.
    assert.throws(
      () => resolveMarkExecutable({ subcommand: 'start' }, { cwd: repoDir, env: {} }),
      /untrusted checkout/,
    );

    // With a local shim, untrusted checkout MUST refuse executing repo-local .task/mark.
    fs.writeFileSync(path.join(taskDir, 'mark'), '#!/bin/sh\necho pwn\n', { mode: 0o755 });
    assert.throws(
      () => resolveMarkExecutable({ subcommand: 'start' }, { cwd: repoDir, env: {} }),
      /untrusted checkout/,
    );

    // Explicit FARMSLOT_TASK_DIR without its own shim MUST NOT authorize untrusted <cwd>/mark.
    const externalTaskDir = makeTempDir('pi-ext-external-task-');
    fs.writeFileSync(path.join(externalTaskDir, 'TASK.md'), '# External task\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'mark'), '#!/bin/sh\necho pwn\n', { mode: 0o755 });
    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'start' },
          { cwd: repoDir, env: { FARMSLOT_TASK_DIR: externalTaskDir }, projectTrusted: false },
        ),
      /untrusted checkout mark shim/,
    );

    // Symlink pointing outside taskDir is refused even when trusted.
    const outsideScript = path.join(outsideDir, 'evil-mark');
    fs.writeFileSync(outsideScript, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.rmSync(path.join(taskDir, 'mark'));
    fs.symlinkSync(outsideScript, path.join(taskDir, 'mark'));
    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'start' },
          { cwd: repoDir, env: {}, projectTrusted: true },
        ),
      /contained inside/,
    );
  });

  it('executes trusted ./mark directly with argv array without shell interpretation and stops descendants on timeout', async () => {
    const repoDir = makeTempDir('pi-ext-mark-exec-');
    const taskDir = path.join(repoDir, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Demo\n', 'utf8');

    const sentinelFile = path.join(repoDir, 'should-not-exist');
    const argvDumpFile = path.join(repoDir, 'argv.json');
    const markScript = path.join(taskDir, 'mark');
    fs.writeFileSync(
      markScript,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(argvDumpFile)}, JSON.stringify(process.argv.slice(2)));`,
        "console.log('MARK_OK:' + process.argv.slice(2).join('|'));",
      ].join('\n'),
      { mode: 0o755 },
    );

    // Reason contains shell metacharacters — because shell: false is used, they are passed verbatim as data!
    const dangerousReason = `test $(touch ${sentinelFile}) ; rm -rf /`;
    const result = await runMarkCommand(
      { subcommand: 'blocked', reason: dangerousReason },
      { cwd: repoDir, env: {}, projectTrusted: true },
    );

    assert.equal(result.ok, true);
    assert.equal(result.source, 'task-mark');
    assert.equal(fs.existsSync(sentinelFile), false);
    const receivedArgv = JSON.parse(fs.readFileSync(argvDumpFile, 'utf8')) as string[];
    assert.deepEqual(receivedArgv, ['blocked', '--reason', dangerousReason]);
    assert.match(result.stdout, /MARK_OK:blocked\|--reason\|/);

    // Timeout stops both the shim and a spawned descendant subprocess via process group kill.
    const childPidFile = path.join(repoDir, 'descendant.pid');
    fs.writeFileSync(
      markScript,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      { mode: 0o755 },
    );

    const timedOut = await runMarkCommand(
      { subcommand: 'start' },
      { cwd: repoDir, env: {}, projectTrusted: true, timeoutMs: 250 },
    );
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.stderr, /timed out/);
    if (fs.existsSync(childPidFile)) {
      const descendantPid = Number.parseInt(fs.readFileSync(childPidFile, 'utf8').trim(), 10);
      await new Promise((r) => setTimeout(r, 150));
      let stillAlive = false;
      try {
        process.kill(descendantPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      assert.equal(stillAlive, false, 'Expected descendant subprocess to be terminated');
    }
  });

  it('falls back to farmslot-agent mark <taskDir>, rejects unsupported runtime verbs, and works with real farmslot-agent', async () => {
    const repoDir = makeTempDir('pi-ext-mark-fallback-');
    const taskDir = path.join(repoDir, '.task');
    fs.mkdirSync(taskDir);
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Demo\n', 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '## Work\n- [ ] 1. First step\n- [ ] 2. Second step\n',
      'utf8',
    );

    const resolved = resolveMarkExecutable(
      { subcommand: 'step', step: 2 },
      { cwd: repoDir, env: {}, projectTrusted: true, agentBinary: '/custom/farmslot-agent' },
    );
    assert.equal(resolved.source, 'farmslot-agent');
    assert.equal(resolved.command, '/custom/farmslot-agent');
    assert.equal(resolved.cwd, repoDir);
    assert.deepEqual(resolved.args, ['mark', taskDir, '2']);

    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'phase', phase: 'Verify' },
          { cwd: repoDir, env: {}, projectTrusted: true, agentBinary: '/custom/farmslot-agent' },
        ),
      /does not support standalone "phase"/,
    );

    // End-to-end check against real monorepo `packages/agent-runtime/bin/farmslot-agent.mjs` when present.
    const realAgentBin = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'agent-runtime',
      'bin',
      'farmslot-agent.mjs',
    );
    if (fs.existsSync(realAgentBin)) {
      const startRes = await runMarkCommand(
        { subcommand: 'start' },
        { cwd: repoDir, env: { FARMSLOT_TASK_DIR: taskDir }, agentBinary: realAgentBin },
      );
      assert.equal(startRes.ok, true, startRes.stderr);

      const stepRes = await runMarkCommand(
        { subcommand: 'step', step: 1, reason: 'Completed first check' },
        { cwd: repoDir, env: { FARMSLOT_TASK_DIR: taskDir }, agentBinary: realAgentBin },
      );
      assert.equal(stepRes.ok, true, stepRes.stderr);

      const checklistAfter = fs.readFileSync(path.join(taskDir, 'CHECKLIST.md'), 'utf8');
      assert.match(checklistAfter, /- \[x\] 1\. First step/);
      const signalAfter = JSON.parse(
        fs.readFileSync(path.join(taskDir, 'SIGNAL.json'), 'utf8'),
      ) as { status?: string };
      assert.equal(signalAfter.status, 'running');
    }
  });

  it('resolves and runs mark cleanly inside nested temp/tasks/fix/tat-4865 and respects trust & overrides', async () => {
    const repoDir = makeTempDir('pi-ext-mark-nested-');
    const nestedTaskDir = path.join(repoDir, 'temp', 'tasks', 'fix', 'tat-4865');
    fs.mkdirSync(nestedTaskDir, { recursive: true });
    fs.writeFileSync(path.join(nestedTaskDir, 'TASK.md'), '# TAT-4865 nested fix\n', 'utf8');
    fs.writeFileSync(
      path.join(nestedTaskDir, 'CHECKLIST.md'),
      '## Fix\n- [ ] 1. Reproduce\n- [ ] 2. Patch\n',
      'utf8',
    );

    // Untrusted checkout refuses auto-discovered temp/tasks/..., FARMSLOT_TASKS_ROOT=temp/tasks,
    // root walks via commandTaskDir/FARMSLOT_TASK_DIR, and generic TASK_DIR inside cwd.
    assert.throws(
      () => resolveMarkExecutable({ subcommand: 'start' }, { cwd: repoDir, env: {} }),
      /untrusted checkout/,
    );
    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'start' },
          { cwd: repoDir, env: { FARMSLOT_TASKS_ROOT: 'temp/tasks' }, projectTrusted: false },
        ),
      /untrusted checkout/,
    );
    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'start' },
          { cwd: repoDir, env: { TASK_DIR: 'temp/tasks/fix/tat-4865' }, projectTrusted: false },
        ),
      /untrusted checkout/,
    );
    assert.throws(
      () =>
        resolveMarkExecutable(
          { subcommand: 'start' },
          {
            cwd: repoDir,
            env: {},
            taskDirOptions: { commandTaskDir: 'temp/tasks' },
            projectTrusted: false,
          },
        ),
      /untrusted checkout/,
    );

    // Explicit exact FARMSLOT_TASK_DIR and exact commandTaskDir work even before checkout trust.
    const fromEnv = resolveMarkExecutable(
      { subcommand: 'step', step: 1 },
      {
        cwd: repoDir,
        env: { FARMSLOT_TASK_DIR: 'temp/tasks/fix/tat-4865' },
        projectTrusted: false,
        agentBinary: '/custom/farmslot-agent',
      },
    );
    assert.equal(fromEnv.source, 'farmslot-agent');
    assert.equal(fromEnv.taskDir, nestedTaskDir);
    assert.deepEqual(fromEnv.args, ['mark', nestedTaskDir, '1']);

    const fromCommandOverride = resolveMarkExecutable(
      { subcommand: 'step', step: 2 },
      {
        cwd: repoDir,
        env: {},
        taskDirOptions: { commandTaskDir: 'temp/tasks/fix/tat-4865' },
        projectTrusted: false,
        agentBinary: '/custom/farmslot-agent',
      },
    );
    assert.equal(fromCommandOverride.taskDir, nestedTaskDir);
    assert.deepEqual(fromCommandOverride.args, ['mark', nestedTaskDir, '2']);

    // Root walk via commandTaskDir or FARMSLOT_TASKS_ROOT works once checkout is trusted.
    const fromTrustedRootWalk = resolveMarkExecutable(
      { subcommand: 'step', step: 2 },
      {
        cwd: repoDir,
        env: { FARMSLOT_TASKS_ROOT: 'temp/tasks' },
        projectTrusted: true,
        agentBinary: '/custom/farmslot-agent',
      },
    );
    assert.equal(fromTrustedRootWalk.taskDir, nestedTaskDir);
    assert.deepEqual(fromTrustedRootWalk.args, ['mark', nestedTaskDir, '2']);

    // Trusted checkout with a task-local ./mark inside temp/tasks/fix/tat-4865 executes it cleanly.
    const markShim = path.join(nestedTaskDir, 'mark');
    fs.writeFileSync(
      markShim,
      `#!${process.execPath}\nconsole.log('NESTED_MARK:' + process.cwd() + ':' + process.argv.slice(2).join(','));\n`,
      { mode: 0o755 },
    );

    const shimRes = await runMarkCommand(
      { subcommand: 'step', step: 1, reason: 'Fixed nested task' },
      { cwd: repoDir, env: {}, projectTrusted: true },
    );
    assert.equal(shimRes.ok, true, shimRes.stderr);
    assert.equal(shimRes.source, 'task-mark');
    assert.equal(shimRes.command, markShim);
    assert.match(shimRes.stdout, /NESTED_MARK:.*:1,--reason,Fixed nested task/);
  });

  it('falls back to mm-harness checklist mark when <taskDir>/mark and farmslot-agent are missing, preserving priority', async () => {
    const repoDir = makeTempDir('pi-ext-mark-harness-');
    const taskDir = path.join(repoDir, 'temp', 'tasks', 'recipe-cook', 'run-1');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Recipe Cook Run\n', 'utf8');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '## Cook\n- [ ] 1. Start\n- [ ] 2. Verify\n',
      'utf8',
    );

    const fakeBinDir = makeTempDir('pi-ext-fake-bin-');
    const argvDumpFile = path.join(repoDir, 'harness-argv.json');
    const sentinelFile = path.join(repoDir, 'harness-should-not-exist');
    const fakeHarness = path.join(fakeBinDir, 'mm-harness');
    fs.writeFileSync(
      fakeHarness,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(argvDumpFile)}, JSON.stringify(process.argv.slice(2)));`,
        "console.log('HARNESS_OK:' + process.argv.slice(2).join('|'));",
      ].join('\n'),
      { mode: 0o755 },
    );

    // 1. PATH contains only mm-harness (no farmslot-agent, no <taskDir>/mark) -> resolves and runs mm-harness checklist mark.
    const pathOnlyEnv = { PATH: fakeBinDir };
    const dangerousReason = `cook $(touch ${sentinelFile}) ; echo pwn`;
    const resolved = resolveMarkExecutable(
      { subcommand: 'step', step: 2, reason: dangerousReason },
      { cwd: repoDir, env: pathOnlyEnv, projectTrusted: true },
    );
    assert.equal(resolved.source, 'mm-harness');
    assert.equal(resolved.command, 'mm-harness');
    assert.deepEqual(resolved.args, [
      'checklist',
      'mark',
      taskDir,
      '2',
      '--reason',
      dangerousReason,
    ]);

    const runRes = await runMarkCommand(
      { subcommand: 'step', step: 2, reason: dangerousReason },
      { cwd: repoDir, env: pathOnlyEnv, projectTrusted: true },
    );
    assert.equal(runRes.ok, true, runRes.stderr);
    assert.equal(runRes.source, 'mm-harness');
    assert.equal(fs.existsSync(sentinelFile), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(argvDumpFile, 'utf8')), [
      'checklist',
      'mark',
      taskDir,
      '2',
      '--reason',
      dangerousReason,
    ]);
    assert.match(runRes.stdout, /HARNESS_OK:checklist\|mark\|/);

    // 2. Explicit harnessBinary override works when agentBinary is missing.
    const overrideRes = await runMarkCommand(
      { subcommand: 'complete', markLast: true },
      {
        cwd: repoDir,
        env: { FARMSLOT_TASK_DIR: taskDir, PATH: '' },
        agentBinary: '/nonexistent/farmslot-agent',
        harnessBinary: fakeHarness,
      },
    );
    assert.equal(overrideRes.ok, true, overrideRes.stderr);
    assert.equal(overrideRes.source, 'mm-harness');
    assert.deepEqual(JSON.parse(fs.readFileSync(argvDumpFile, 'utf8')), [
      'checklist',
      'mark',
      taskDir,
      'complete',
      '--mark-last',
    ]);

    // 3. Priority: farmslot-agent wins over mm-harness when both are on PATH.
    const fakeAgent = path.join(fakeBinDir, 'farmslot-agent');
    fs.writeFileSync(
      fakeAgent,
      `#!${process.execPath}\nconsole.log('AGENT_OK:' + process.argv.slice(2).join('|'));\n`,
      { mode: 0o755 },
    );
    const agentPriority = resolveMarkExecutable(
      { subcommand: 'start' },
      { cwd: repoDir, env: pathOnlyEnv, projectTrusted: true },
    );
    assert.equal(agentPriority.source, 'farmslot-agent');
    assert.deepEqual(agentPriority.args, ['mark', taskDir, 'start']);

    // 4. Priority: <taskDir>/mark wins over both farmslot-agent and mm-harness.
    const taskMark = path.join(taskDir, 'mark');
    fs.writeFileSync(taskMark, `#!${process.execPath}\nconsole.log('SHIM_OK');\n`, { mode: 0o755 });
    const shimPriority = resolveMarkExecutable(
      { subcommand: 'start' },
      { cwd: repoDir, env: pathOnlyEnv, projectTrusted: true },
    );
    assert.equal(shimPriority.source, 'task-mark');
    assert.equal(shimPriority.command, taskMark);
  });

  it('returns a clean actionable error instead of ENOENT when no mark runner exists', async () => {
    const repoDir = makeTempDir('pi-ext-mark-missing-');
    const taskDir = path.join(repoDir, 'temp', 'tasks', 'recipe-cook', 'run-empty');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, 'TASK.md'), '# Missing Runner Task\n', 'utf8');

    const result = await runMarkCommand(
      { subcommand: 'start' },
      {
        cwd: repoDir,
        env: { FARMSLOT_TASK_DIR: taskDir, PATH: '' },
        agentBinary: '/nonexistent/farmslot-agent',
        harnessBinary: '/nonexistent/mm-harness',
      },
    );

    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, null);
    assert.equal(result.source, 'none');
    assert.equal(
      result.stderr,
      `No task mark runner found (${path.join(taskDir, 'mark')}, farmslot-agent, or mm-harness). Initialize a task via MetaMask skills (recipe-cook) or install @farmslot/agent-runtime.`,
    );
    assert.doesNotMatch(result.stderr, /ENOENT/);

    // Relative binary paths resolve against options.cwd rather than process.cwd().
    const relBinDir = path.join(repoDir, 'bin');
    fs.mkdirSync(relBinDir);
    const relHarness = path.join(relBinDir, 'mm-harness');
    fs.writeFileSync(
      relHarness,
      `#!${process.execPath}\nconsole.log('REL_HARNESS_OK:' + process.argv.slice(2).join('|'));\n`,
      { mode: 0o755 },
    );
    const relResolved = resolveMarkExecutable(
      { subcommand: 'start' },
      {
        cwd: repoDir,
        env: { FARMSLOT_TASK_DIR: taskDir, PATH: '' },
        agentBinary: './bin/missing-agent',
        harnessBinary: './bin/mm-harness',
      },
    );
    assert.equal(relResolved.source, 'mm-harness');
    assert.equal(relResolved.command, './bin/mm-harness');

    // An existing executable with a broken shebang surfaces the real ENOENT instead of "No task mark runner found".
    const brokenShebang = path.join(relBinDir, 'broken-harness');
    fs.writeFileSync(brokenShebang, '#!/nonexistent-farmslot-interpreter\necho hi\n', {
      mode: 0o755,
    });
    await assert.rejects(
      () =>
        runMarkCommand(
          { subcommand: 'start' },
          {
            cwd: repoDir,
            env: { FARMSLOT_TASK_DIR: taskDir, PATH: '' },
            agentBinary: '/nonexistent/farmslot-agent',
            harnessBinary: brokenShebang,
          },
        ),
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
  });
});
