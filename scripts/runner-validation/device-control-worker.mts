// One real native Haiku worker for device-control-proof.mts, busy with a long command, so the
// take-over fence has something to stop. Opt in with FARMSLOT_DEVICE_PROOF_WORKER=1.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';

import type { DeviceStack } from './device-control-stack.mts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read: () => Promise<boolean>, what: string, timeoutMs = 60_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await pause(100))
    if (await read()) return;
  throw new Error(`never saw ${what}`);
}

export async function startBusyWorker(stack: DeviceStack, slotId: string, steps: Run['steps']) {
  const { nativeSessionManager: manager } =
    await import('../../services/gateway/src/runners/native/manager.js');
  const { nativeWorkerLaunchDigest } =
    await import('../../packages/agent-runtime/src/native/worker-launch.js');
  const { readRunProgress } = await import('../../services/gateway/src/runners/run-progress.js');
  const { getRun } = await import('../../services/gateway/src/runs/store.js');
  const owner = stack.people.agents.principal.id;
  const runId = stack.runs[slotId]!;
  const launch = {
    leaseId: randomUUID(),
    safetyTier: 'full-auto' as const,
    environment: { set: {}, unset: ['JIRA_API_TOKEN', 'CONSENSYS_ATLASSIAN_API_TOKEN'] },
  };
  const info = await manager.ensureWorker(
    owner,
    {
      sessionId: randomUUID(),
      runner: 'claude',
      model: 'haiku',
      cwd: path.join(stack.root, 'repos', slotId),
    },
    launch,
  );
  const target = { sessionId: info.id, generation: info.generation, leaseId: launch.leaseId };
  const commandId = randomUUID();
  await manager.sendWorker(
    owner,
    target,
    commandId,
    'Run the shell command `sleep 90` once in the foreground, then reply DONE. Do nothing else.',
  );
  const at = new Date().toISOString();
  stack.updateRun(runId, {
    status: 'monitoring',
    steps,
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Worker',
        runner: 'claude',
        model: 'haiku',
        runId,
        slotId,
        status: 'working',
        updatedAt: at,
        nativeSession: {
          ...target,
          ownerPrincipalId: owner,
          executionNodeId: 'local',
          commandId,
          stateDirectory: manager.workerStateDirectory(owner, info.id),
          launchDigest: nativeWorkerLaunchDigest(launch),
          launchRequestedAt: at,
          acceptedAt: at,
        },
      },
    ],
  });
  const progress = async () => (await readRunProgress(getRun(runId)!)).kind;
  // Busy means its command is really running, not only that the prompt was accepted.
  const sleeping = () => {
    const table = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' });
    return /(^|\n)sleep 90(\n|$)/.test(table);
  };
  await until(async () => (await progress()) === 'making-progress' && sleeping(), 'a busy worker');
  return {
    progress,
    sleeping,
    stop: () => manager.closeWorker(owner, target),
  };
}
