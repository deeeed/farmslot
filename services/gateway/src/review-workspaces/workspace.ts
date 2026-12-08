import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { NATIVE_WORKER_STATE } from '@farmslot/agent-runtime/native';
import {
  DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS,
  isTerminalRunStatus,
  type PoolConfig,
  type ReviewWorkspaceBinding,
  type Run,
} from '@farmslot/protocol';
import { reportedFarmPaths } from '@farmslot/slot-config';

import { execFileArgv, isLocal } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { execNativeNodeArgv, routeNativeExecution } from '../runners/native/node.js';
import {
  claimReviewWorkspaceTransfer,
  getAllRuns,
  getAllRunsWithArchived,
  getRun,
  persistRunNow,
  updateRun,
} from '../runs/store.js';
import { workspaceTerminalOperation } from '../runtime/workspace-terminal.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';

import type { ReviewWorkspaceAdmission } from './admission.js';
import { REVIEW_SKILL_INSTALL_SCRIPT } from './skill-install.js';
import { useReviewWorkspaceStorage } from './storage-use.js';
import { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';
import { resolveAllocateSeedPayload } from './workspace-seed.js';

export { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';

export interface ReviewWorkspaceSessionCleanup {
  runnerSessionId?: string;
  format?: 'codex-jsonl';
  path?: string;
  cwd: string;
  cwds?: string[];
  stateDirectory?: string;
  nativeSessionId?: string;
  ownerPrincipalId?: string;
}

interface WorkspaceOptions {
  assertCurrent: () => void | Promise<void>;
}

interface AllocateOptions extends WorkspaceOptions {
  headSha: string;
  baseSha: string;
  repositoryUrl: string;
}

export interface ReviewTaskStart {
  pr: number;
  command: string;
  boundFolder?: string;
}

function ownedRun(runId: string): Run {
  const run = getRun(runId);
  if (
    !run ||
    run.flowType !== 'review-pr' ||
    !['native', 'tmux'].includes(run.transport ?? '') ||
    run.slotId !== null ||
    !run.reviewWorkspaceTarget ||
    !run.nativeOwnerPrincipalId
  )
    throw new Error('Review workspace requires an owned native review run without a slot');
  assertNativeRunOwner(run);
  if (run.reviewWorkspace?.transferredTo)
    throw new Error(`Review workspace belongs to run ${run.reviewWorkspace.transferredTo.runId}`);
  return run;
}

const operations = new Set<string>();

async function exclusive<T>(runId: string, operation: () => Promise<T>): Promise<T> {
  if (operations.has(runId))
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_OPERATION_PENDING',
      'Review workspace operation is still running',
    );
  operations.add(runId);
  try {
    return await useReviewWorkspaceStorage(operation);
  } finally {
    operations.delete(runId);
  }
}

function identityFor(run: Run, binding: ReviewWorkspaceBinding, subject: AllocateOptions) {
  return {
    runId: run.id,
    workspaceId: binding.workspaceId,
    owner: run.nativeOwnerPrincipalId,
    project: run.project,
    machine: binding.machine,
    executionNodeId: binding.executionNodeId,
    repositoryUrl: subject.repositoryUrl,
    headSha: subject.headSha,
    baseSha: subject.baseSha,
  };
}

async function executeWorkspace(
  run: Run,
  action: 'allocate' | 'cleanup' | 'cancel' | 'purge' | 'start-review-task',
  subject: AllocateOptions & {
    session?: ReviewWorkspaceSessionCleanup;
    reviewTaskStart?: ReviewTaskStart;
    pool?: PoolConfig;
  },
) {
  const binding = structuredClone(run.reviewWorkspace!);
  const expected = JSON.stringify({
    identity: identityFor(run, binding, subject),
    sourceSubject: run.reviewWorkspaceSubject,
    binding,
    generation: run.engineState?.generation ?? 0,
  });
  const check = async () => {
    await subject.assertCurrent();
    const current = ownedRun(run.id);
    if (
      (action === 'cleanup' || action === 'purge') &&
      current.agentContexts?.some(
        (context) => context.nativeSession && !context.nativeSession.closedAt,
      )
    )
      throw new Error('Confirm native worker process closure before deleting a review checkout');
    if (
      !current.reviewWorkspace ||
      JSON.stringify({
        identity: identityFor(current, current.reviewWorkspace, subject),
        sourceSubject: current.reviewWorkspaceSubject,
        binding: current.reviewWorkspace,
        generation: current.engineState?.generation ?? 0,
      }) !== expected
    )
      throw new Error('Review workspace ownership or generation changed during node operation');
  };
  const root = path.posix.resolve(binding.checkoutPath, '../../..');
  const seedPayload = await resolveAllocateSeedPayload(
    action,
    binding.machine,
    run.project,
    subject.pool,
  );
  const argv = [
    'node',
    '-e',
    REVIEW_WORKSPACE_SCRIPT,
    JSON.stringify({
      root,
      identity: identityFor(run, binding, subject),
      generation: run.engineState?.generation ?? 0,
      action,
      contributionBaseSha: run.reviewWorkspaceSubject?.contributionBaseSha,
      taskPath: binding.taskPath,
      previousTaskPath: binding.continuedFrom?.taskPath,
      ...(binding.continuedFrom
        ? {
            previousIdentity: {
              ...identityFor(run, binding, subject),
              runId: binding.continuedFrom.runId,
              headSha: binding.continuedFrom.headSha,
              baseSha: binding.continuedFrom.baseSha,
            },
          }
        : {}),
      allowCancelled: (action === 'cleanup' || action === 'purge') && run.status === 'cancelled',
      ...(subject.session ? { session: subject.session } : {}),
      ...(subject.reviewTaskStart ? { reviewTaskStart: subject.reviewTaskStart } : {}),
      ...seedPayload,
    }),
  ];
  await check();
  const result =
    binding.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 300_000 })
      : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, binding.machine, argv, 300_000);
  await check();
  const receipt = result.stdout
    ? (JSON.parse(result.stdout) as {
        state?: string;
        stdout?: string;
        stderr?: string;
        error?: { code?: string; message?: string };
      })
    : undefined;
  if (result.exitCode !== 0)
    throw new GatewayMethodError(
      receipt?.error?.code === 'REVIEW_WORKSPACE_OPERATION_PENDING'
        ? receipt.error.code
        : 'REVIEW_WORKSPACE_ALLOCATION_FAILED',
      receipt?.error?.message || result.stderr || 'Workspace operation failed',
    );
  if (
    receipt?.state !==
    (action === 'allocate'
      ? 'ready'
      : action === 'cancel'
        ? 'cancelled'
        : action === 'purge'
          ? 'purged'
          : action === 'start-review-task'
            ? 'review-task'
            : 'cleaned')
  )
    throw new Error('Workspace operation returned an invalid receipt');
  return receipt;
}

export async function executeWorkspaceReviewTaskStart(
  run: Run,
  subject: Omit<AllocateOptions, 'assertCurrent'>,
  start: ReviewTaskStart,
  assertCurrent: WorkspaceOptions['assertCurrent'],
): Promise<{ stdout: string; stderr: string }> {
  const receipt = await executeWorkspace(run, 'start-review-task', {
    ...subject,
    assertCurrent,
    reviewTaskStart: start,
  });
  if (typeof receipt.stdout !== 'string' || typeof receipt.stderr !== 'string')
    throw new Error('Review workspace returned no skill output');
  return { stdout: receipt.stdout, stderr: receipt.stderr };
}

export async function allocateReviewWorkspace(
  runId: string,
  admission: ReviewWorkspaceAdmission,
  options: AllocateOptions,
): Promise<ReviewWorkspaceBinding> {
  return exclusive(runId, async () => {
    await options.assertCurrent();
    const initial = ownedRun(runId);
    const owner = initial.nativeOwnerPrincipalId!;
    if (
      admission.project.name !== initial.project ||
      options.repositoryUrl !== admission.project.repoUrl ||
      admission.pool.machine !== initial.reviewWorkspaceTarget!.machine ||
      admission.executionNodeId !==
        (isLocal(admission.pool.host, admission.pool.machine) ? 'local' : admission.pool.machine)
    )
      throw new Error('Review workspace admission no longer matches the run or repository');
    for (const sha of [options.headSha, options.baseSha])
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
        throw new Error('Review workspace requires full immutable commit SHAs');
    const subject = initial.reviewWorkspaceSubject;
    if (
      !subject ||
      subject.repositoryUrl !== options.repositoryUrl ||
      subject.headSha !== options.headSha ||
      subject.baseSha !== options.baseSha
    )
      throw new Error('Review workspace source does not match its frozen subject');
    const initialGeneration = initial.engineState?.generation ?? 0;
    const initialStatus = initial.status;
    const initialProject = initial.project;
    const initialSubject = JSON.stringify(subject);
    const originalBinding = initial.reviewWorkspace
      ? structuredClone(initial.reviewWorkspace)
      : undefined;
    let expectedBinding = originalBinding;
    const assertAllocationCurrent = () => {
      const current = ownedRun(runId);
      if (
        current.nativeOwnerPrincipalId !== owner ||
        current.status !== initialStatus ||
        current.project !== initialProject ||
        current.reviewWorkspaceTarget?.machine !== admission.pool.machine ||
        (current.engineState?.generation ?? 0) !== initialGeneration ||
        JSON.stringify(current.reviewWorkspaceSubject) !== initialSubject ||
        !isDeepStrictEqual(current.reviewWorkspace, expectedBinding)
      )
        throw new Error('Review workspace ownership changed during allocation');
      return current;
    };
    const trace = initial.repeatReviewContext?.session;
    const retainedCwd =
      trace?.continuity === 'resumed' &&
      (await import('../runners/registry.js')).getRunnerDefinition(initial.metrics.runner)
        .sessionContinuation.terminal?.workspace === 'retained';
    let prior: Run | undefined;
    let baseline: Run | undefined;
    let history: Run[] = [];
    if (originalBinding?.continuedFrom || retainedCwd) {
      await options.assertCurrent();
      if (!trace?.reviewId || !trace.priorSessionId || !initial.repeatReviewContext?.priorRunId)
        throw new Error('The retained reviewer has no verified baseline');
      const { resolveWorkspaceContinuationSource } = await import('./continuity.js');
      history = await getAllRunsWithArchived();
      baseline = history.find(
        (candidate) => candidate.id === initial.repeatReviewContext!.priorRunId,
      );
      if (!baseline) throw new Error('The retained reviewer baseline is unavailable');
      prior = resolveWorkspaceContinuationSource(
        initial,
        baseline,
        (id) => history.find((candidate) => candidate.id === id),
        trace.reviewId,
      );
      if (
        !prior.reviewWorkspace ||
        !prior.reviewWorkspaceSubject ||
        prior.id !== trace.priorRunId ||
        getAllRuns().some(
          (other) =>
            other.id !== runId &&
            !isTerminalRunStatus(other.status) &&
            other.agentContexts?.some(
              (context) => context.runnerSessionId === trace.priorSessionId,
            ),
        )
      )
        throw new Error('The retained reviewer workspace is unavailable or busy');
      await options.assertCurrent();
    }
    const sourceBinding = originalBinding ?? prior?.reviewWorkspace;
    const workspaceId = sourceBinding?.workspaceId ?? randomUUID();
    const state = (await routeNativeExecution(owner, NATIVE_WORKER_STATE, {
      executionNodeId: admission.executionNodeId,
      sessionId: workspaceId,
    })) as { stateDirectory: string };
    await options.assertCurrent();
    assertAllocationCurrent();
    // Native state layout is <native-root>/workers/<owner-hash>/<session-id>.
    // Workspaces are siblings of native-root so writable output never grants access to profiles.
    const ownerHash = createHash('sha256').update(owner).digest('hex');
    const suffix = `/workers/${ownerHash}/${workspaceId}`;
    if (!state.stateDirectory.startsWith('/') || !state.stateDirectory.endsWith(suffix))
      throw new Error('Node returned an incompatible worker state root');
    const nativeRoot = state.stateDirectory.slice(0, -suffix.length);
    const configuredRoot = admission.project.staticReview?.workspace?.root;
    const report = reportedFarmPaths(admission.pool.machine);
    const reportedRoot = report?.layout === 2 ? report.state.reviewWorkspaces : undefined;
    const root = sourceBinding
      ? path.posix.resolve(sourceBinding.checkoutPath, '../../..')
      : path.posix.join(
          configuredRoot ??
            reportedRoot ??
            path.posix.join(path.posix.dirname(nativeRoot), 'review-workspaces'),
          ownerHash,
        );
    const workspace = path.posix.join(root, 'runs', workspaceId);
    const taskPath =
      originalBinding?.taskPath ??
      (prior ? path.posix.join(workspace, 'tasks', runId) : path.posix.join(workspace, 'task'));
    const binding: ReviewWorkspaceBinding = {
      workspaceId,
      machine: admission.pool.machine,
      executionNodeId: admission.executionNodeId,
      checkoutPath: path.posix.join(workspace, 'source'),
      taskPath,
      artifactPath: path.posix.join(taskPath, 'artifacts'),
      ...(originalBinding?.continuedFrom
        ? { continuedFrom: originalBinding.continuedFrom }
        : prior
          ? {
              continuedFrom: {
                runId: prior.id,
                headSha: prior.reviewWorkspaceSubject!.headSha,
                baseSha: prior.reviewWorkspaceSubject!.baseSha,
                taskPath: prior.reviewWorkspace!.taskPath,
              },
            }
          : {}),
      ...(originalBinding?.support ? { support: originalBinding.support } : {}),
      ...(originalBinding?.reviewTask ? { reviewTask: originalBinding.reviewTask } : {}),
      ...(!originalBinding
        ? {
            retentionDays:
              admission.project.staticReview?.workspace?.retentionDays ??
              DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS,
          }
        : originalBinding.retentionDays !== undefined
          ? { retentionDays: originalBinding.retentionDays }
          : {}),
      ...(originalBinding?.retainedAt
        ? { retainedAt: originalBinding.retainedAt, retainedUntil: originalBinding.retainedUntil }
        : {}),
    };
    if (originalBinding && !isDeepStrictEqual(originalBinding, binding))
      throw new Error('Persisted review workspace binding conflicts with node-owned paths');
    updateRun(runId, { reviewWorkspace: binding });
    await persistRunNow(ownedRun(runId), 'review workspace allocation identity');
    expectedBinding = binding;
    if (prior) {
      const { resolveWorkspaceContinuationSource } = await import('./continuity.js');
      await claimReviewWorkspaceTransfer(
        prior.id,
        prior.reviewWorkspace!,
        { runId, generation: initialGeneration },
        (candidate) => {
          if (
            resolveWorkspaceContinuationSource(
              assertAllocationCurrent(),
              candidate.id === baseline!.id ? candidate : baseline!,
              (id) =>
                id === candidate.id ? candidate : history.find((previous) => previous.id === id),
              trace!.reviewId!,
            ).id !== candidate.id
          )
            throw new Error('Review workspace ownership changed before transfer');
        },
      );
      await options.assertCurrent();
      await removeReviewWorkspaceSkills(prior);
      await options.assertCurrent();
    }

    await executeWorkspace(ownedRun(runId), 'allocate', { ...options, pool: admission.pool });
    return structuredClone(binding);
  });
}

export async function cleanupReviewWorkspace(
  runId: string,
  options: WorkspaceOptions,
): Promise<void> {
  return cleanupWorkspace(runId, options, false);
}

export async function purgeReviewWorkspace(
  runId: string,
  options: WorkspaceOptions & { session?: ReviewWorkspaceSessionCleanup },
): Promise<void> {
  return cleanupWorkspace(runId, options, true);
}

async function cleanupWorkspace(
  runId: string,
  options: WorkspaceOptions & { session?: ReviewWorkspaceSessionCleanup },
  purge: boolean,
): Promise<void> {
  return exclusive(runId, async () => {
    await options.assertCurrent();
    const run = ownedRun(runId);
    if (!run.reviewWorkspace) return;
    if (
      run.agentContexts?.some((context) => context.nativeSession && !context.nativeSession.closedAt)
    )
      throw new Error('Confirm native worker process closure before deleting a review checkout');
    const subject = run.reviewWorkspaceSubject;
    if (!subject) throw new Error('Review workspace has no frozen source subject');
    await workspaceTerminalOperation(run, 'stop');
    await options.assertCurrent();
    await removeReviewWorkspaceSkills(run);
    await options.assertCurrent();
    await executeWorkspace(run, purge ? 'purge' : 'cleanup', {
      ...subject,
      assertCurrent: options.assertCurrent,
      session: options.session,
    });
  });
}

/** Durable node-side cancellation also fences an allocation that has not started yet. */
export async function cancelReviewWorkspaceAllocation(
  runId: string,
  options: WorkspaceOptions,
): Promise<void> {
  const run = ownedRun(runId);
  if (!run.reviewWorkspace || !run.reviewWorkspaceSubject) return;
  await executeWorkspace(run, 'cancel', {
    ...run.reviewWorkspaceSubject,
    assertCurrent: options.assertCurrent,
  });
}

/** Remove only verified framework skill links after the reviewer has stopped. */
async function removeReviewWorkspaceSkills(run: Run): Promise<void> {
  const workspace = run.reviewWorkspace;
  if (!workspace?.support) return;
  assertNativeRunOwner(run);
  const argv = [
    'node',
    '-e',
    REVIEW_SKILL_INSTALL_SCRIPT,
    JSON.stringify({
      action: 'cleanup',
      checkout: workspace.checkoutPath,
      skills: workspace.support.skills,
    }),
  ];
  const result =
    workspace.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 300000 })
      : await execNativeNodeArgv(run.nativeOwnerPrincipalId!, workspace.machine, argv, 300000);
  if (result.exitCode !== 0) throw new Error(`Review skill cleanup failed: ${result.stderr}`);
}
