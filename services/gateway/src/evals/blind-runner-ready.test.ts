import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { WorkerTransport } from '@farmslot/protocol';

import type { ProjectVars } from '../core/config.js';
import { makeRun } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

const commands: string[] = [];
mock.module('../host-services/runner-slot-ops.js', {
  namedExports: {
    ...(await import('../host-services/runner-slot-ops.js')),
    runRunnerSlotCommand: async (_vars: unknown, command: string) => {
      commands.push(command);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
});
const tmux = await import('../core/tmux.js');
const sessions: string[] = [];
mock.module('../core/tmux.js', {
  namedExports: {
    ...tmux,
    resolveTmuxSession: async (slotId: string) => {
      sessions.push(slotId);
      return slotId;
    },
  },
});
const { ensureBlindRunnerReady } = await import('./blind-runner-ready.js');

const project: ProjectVars = {
  projectName: 'fixture',
  projectConfig: '/pack/project.json',
  projectFixturesDir: '/pack/fixtures',
  projectTemplatesDir: '/pack/templates',
  projectJson: {},
  runtimeDir: '.agent',
  artifactDir: '.task',
};

const ready = async (transport: WorkerTransport, runner: string) => {
  commands.length = 0;
  sessions.length = 0;
  const vars = { ...makeVars(), machine: 'local', host: 'localhost' };
  const base = makeRun({
    slotId: vars.slotId,
    branch: 'eval/trial',
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
        blind: {
          version: 1,
          baseSha: 'a'.repeat(40),
          problemDigest: 'b'.repeat(64),
          referenceCommits: [],
          referencePatchId: 'c'.repeat(40),
          forbiddenInputs: [],
          isolation: { slotId: vars.slotId, slotEpoch: 1, capsulePath: '/caps' },
        },
      },
    },
  });
  await ensureBlindRunnerReady(
    { ...base, transport },
    { capsule: '/caps', baseSha: 'a'.repeat(40) },
    { vars, project, runner },
  );
};

test('a native blind worker is readied without a tmux session and leaves the login to its host', async () => {
  await ready('native', 'claude');
  assert.equal(commands.length, 1);
  assert.deepEqual(sessions, []);
  assert.match(commands[0]!, /^unset CLAUDE_CONFIG_DIR; /);
  assert.match(commands[0]!, /"loginAtLaunch":true/);
  assert.doesNotMatch(commands[0]!, /show-environment/);

  await ready('tmux', 'claude');
  assert.equal(sessions.length, 1);
  assert.match(commands[0]!, /show-environment/);
  assert.doesNotMatch(commands[0]!, /"loginAtLaunch":true/);

  await ready('native', 'antigravity');
  assert.deepEqual(commands, [], 'a runner without a trial home has nothing to prepare');
});
