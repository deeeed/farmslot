import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import type { ExecOptions } from '../core/index.js';
import { makeVars } from '../runners/test-fixtures.js';

import { gitBranchDiff, gitFiles, gitStatus } from './git.js';
import { execFarmGitArgvOnSlot } from './git-repository.js';

const execFile = promisify(execFileCallback);

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    ...extra,
  };
}

async function runRealLocal(argv: string[], options?: ExecOptions) {
  try {
    const output = await execFile(argv[0], argv.slice(1), {
      cwd: options?.cwd,
      env: cleanGitEnv(options?.env),
      maxBuffer: options?.maxBuffer,
    });
    return { ...output, exitCode: 0 };
  } catch (error) {
    const failure = error as Error & { code?: unknown; stdout?: string; stderr?: string };
    if (typeof failure.code !== 'number') throw error;
    return {
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
      exitCode: failure.code,
    };
  }
}

test('gitStatus, gitFiles, and gitBranchDiff return clean non-git results on a real non-git directory', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-non-git-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'notes.md'), 'hello workspace\n');

  const seenEnvs: Array<Record<string, string> | undefined> = [];
  const deps = {
    resolveRepo: async () => dir,
    loadVars: async () => makeVars({ repo: dir, remoteRepo: dir }),
    runOnSlot: async (_vars: unknown, argv: string[], options?: ExecOptions) => {
      seenEnvs.push(options?.env);
      return runRealLocal(argv, options);
    },
  };

  const status = await gitStatus({ slotId: 'non-git-slot' }, deps);
  assert.deepEqual(status, {
    branch: '',
    headSha: '',
    ahead: 0,
    behind: 0,
    changes: [],
    repository: false,
  });

  const files = await gitFiles({ slotId: 'non-git-slot' }, deps);
  assert.deepEqual(files, { files: [] });

  const branchDiff = await gitBranchDiff({ slotId: 'non-git-slot', base: 'main' }, deps);
  assert.deepEqual(branchDiff, {
    base: 'main',
    head: '',
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
  });

  assert.ok(
    seenEnvs.every((env) => env?.LC_ALL === 'C'),
    'every non-git probe runs with LC_ALL=C so stderr classification is locale-independent',
  );
});

test('gitStatus returns non-git result through execFarmGitArgvOnSlot on a real non-git directory', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-non-git-farm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const result = await gitStatus(
    { slotId: 'non-git-local' },
    {
      resolveRepo: async () => dir,
      loadVars: async () => makeVars({ repo: dir, remoteRepo: dir }),
      runOnSlot: (vars, argv, options) =>
        execFarmGitArgvOnSlot(vars, argv, {
          ...options,
          env: { ...options?.env },
        }),
    },
  );

  assert.deepEqual(result, {
    branch: '',
    headSha: '',
    ahead: 0,
    behind: 0,
    changes: [],
    repository: false,
  });
});

test('gitStatus still rejects permission, corruption, and transport failures', async () => {
  const baseDeps = {
    resolveRepo: async () => '/workspace',
    loadVars: async () => makeVars({ host: 'remote.example', machine: 'remote-node' }),
  };

  await assert.rejects(
    gitStatus(
      { slotId: 'corrupt-slot' },
      {
        ...baseDeps,
        runOnSlot: async () => ({
          stdout: '',
          stderr: 'fatal: not a git repository: /workspace/.git\n',
          exitCode: 128,
        }),
      },
    ),
    /fatal: not a git repository: \/workspace\/\.git/,
  );

  await assert.rejects(
    gitStatus(
      { slotId: 'dubious-slot' },
      {
        ...baseDeps,
        runOnSlot: async () => ({
          stdout: '',
          stderr: 'fatal: detected dubious ownership in repository at /workspace\n',
          exitCode: 128,
        }),
      },
    ),
    /dubious ownership/,
  );
});

test('gitStatus handles remote non-git stderr with LC_ALL=C passed in options', async () => {
  let receivedEnv: Record<string, string> | undefined;
  const result = await gitStatus(
    { slotId: 'remote-non-git' },
    {
      resolveRepo: async () => '/remote/workspace',
      loadVars: async () => makeVars({ host: 'remote.example', machine: 'remote-node' }),
      runOnSlot: async (_vars, _argv, options) => {
        receivedEnv = options?.env;
        return {
          stdout: '',
          stderr: 'fatal: not a git repository (or any parent up to mount point /remote)\n',
          exitCode: 128,
        };
      },
    },
  );

  assert.deepEqual(receivedEnv, { LC_ALL: 'C' });
  assert.deepEqual(result, {
    branch: '',
    headSha: '',
    ahead: 0,
    behind: 0,
    changes: [],
    repository: false,
  });
});
