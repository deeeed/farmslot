// Disposable farm for scripts/e2e-plan-board.mts. No runner or provider binary in it does work.
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const EMPTY = 'board-farm';
export const BUSY = 'busy-farm';

export async function json(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/** A live plan whose first step has an active run; the other steps wait for it. */
async function writeBusyPlan(fixture: string, now: string) {
  const originator = { kind: 'principal', principalId: 'test-automation' };
  const runId = '00000000-0000-4000-8000-000000000001';
  const step = (id: string, laneOrder: number) => ({
    id,
    graphId: 'wg_busy',
    kind: 'backlog',
    backlogItemId: `item-${id}`,
    laneOrder,
    pinnedSlotId: 'board-slot-1',
    updatedAt: now,
    ...(id === 'run'
      ? {
          status: 'running',
          waitingOn: [],
          latestRunId: runId,
          currentFamilyId: runId,
          currentRootRunId: runId,
        }
      : {
          status: 'waiting',
          waitingOn: [
            { kind: 'upstream', edgeId: `we_${id}`, upstreamNodeId: 'run', detail: 'run' },
          ],
        }),
  });
  const link = (toNodeId: string) => ({
    id: `we_${toNodeId}`,
    graphId: 'wg_busy',
    fromNodeId: 'run',
    toNodeId,
    condition: { kind: 'family-done' },
    blocks: 'start',
    required: true,
    status: 'pending',
    unlock: { kind: 'enqueue' },
  });
  await json(path.join(fixture, 'graphs/wg_busy.json'), {
    graph: {
      id: 'wg_busy',
      version: 1,
      project: BUSY,
      title: 'Plan with a running step',
      source: { kind: 'manual' },
      status: 'active',
      defaultFailurePolicy: 'isolate',
      scheduler: {},
      createdAt: now,
      updatedAt: now,
    },
    nodes: [step('run', 0), step('next', 1), step('last', 2)],
    edges: [link('next'), link('last')],
    gates: [],
    ledger: [],
    originator,
  });
  await json(
    path.join(fixture, '.backlog.json'),
    ['run', 'next', 'last'].map((id, index) => ({
      id: `item-${id}`,
      project: BUSY,
      title: `Step ${id}`,
      sourceKind: 'manual',
      sourceRef: `MANUAL-00000${index + 1}`,
      flowType: 'dev',
      status: id === 'run' ? 'running' : 'ready',
      priority: 10,
      createdAt: now,
      updatedAt: now,
      workGraphId: 'wg_busy',
      workNodeId: id,
      allowedSlots: ['board-slot-1'],
      ...(id === 'run' ? { runId, lastObservedRunStatus: 'monitoring' } : {}),
      originator,
    })),
  );
  await json(path.join(fixture, 'runs', `${runId}.json`), {
    id: runId,
    recordedEvidenceContractVersion: 1,
    flowType: 'dev',
    status: 'monitoring',
    project: BUSY,
    ticketOrPr: 'MANUAL-000001',
    taskFile: null,
    backlogItemId: 'item-run',
    workGraphId: 'wg_busy',
    workNodeId: 'run',
    steps: [{ name: 'monitor', status: 'running' }],
    decisions: [],
    metrics: { nudgeCount: 0, model: null, runner: null },
    familyId: runId,
    parentRunId: null,
    familyRootTicketOrPr: 'MANUAL-000001',
    lane: 'production',
    slotId: null,
    branch: null,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    statusChangedAt: now,
    originator,
  });
}

/** Two-project farm: `board-farm` has no plan, `busy-farm` has a live one. */
export async function writePlanBoardFixture(root: string, fixture: string) {
  execFileSync('git', ['clone', '--shared', '--no-checkout', root, fixture], { stdio: 'pipe' });
  for (const name of ['scripts', 'services', 'packages', 'node_modules'])
    await symlink(path.join(root, name), path.join(fixture, name));
  await writeFile(path.join(fixture, 'CLAUDE.md'), '# Isolated browser validation fixture\n');
  const now = new Date().toISOString();
  const rows = [];
  for (const [index, project] of [EMPTY, BUSY].entries()) {
    await json(path.join(fixture, 'projects', project, 'project.json'), {
      name: project,
      repo_url: `https://github.com/example/${project}.git`,
      ci: { repo: `example/${project}` },
    });
    const slots = (index ? [1] : [1, 2]).map((n) => ({
      id: index ? `board-slot-${n}` : `plan-slot-${n}`,
      enabled: true,
      repo: fixture,
      session: `plan-board-unused-${index}-${n}`,
      resources: {},
    }));
    await json(path.join(fixture, 'pool', `node-${index}.json`), {
      machine: `node-${index}`,
      host: 'localhost',
      ssh_user: process.env.USER ?? 'operator',
      project,
      platform: 'cli',
      os: process.platform,
      slots,
    });
    for (const slot of slots)
      rows.push({
        slot: slot.id,
        machine: `node-${index}`,
        project,
        platform: 'cli',
        repo: fixture,
        session: slot.session,
        lifecycle: 'ready',
        phase: null,
        agent: 'idle',
        enabled: true,
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-' },
      });
  }
  await json(path.join(fixture, '.farm-status.json'), { checked_at: now, slots: rows });
  await writeBusyPlan(fixture, now);
  // No runner or provider binary may do real work from this fixture.
  await mkdir(path.join(fixture, 'bin'));
  for (const name of ['gh', 'claude', 'codex', 'cursor-agent', 'agent'])
    await writeFile(path.join(fixture, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}
