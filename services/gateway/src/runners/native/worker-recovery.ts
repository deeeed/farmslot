import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  isTerminalRunStatus,
  Methods,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { selectAgentContext, upsertAgentContext } from '../../agents/contexts.js';
import { resolveNativeContext } from '../../agents/native-context.js';
import {
  executionNodeMatchesSlot,
  loadProjectVars,
  loadSlotVars,
  readSlotRow,
} from '../../core/index.js';
import { acquireNativeWorkerRecovery } from '../../core/native-worker-exclusion.js';
import { slotRealpath } from '../../core/slot-io.js';
import { shellQuote } from '../../core/tmux.js';
import { blindNativeRole } from '../../evals/blind-git.js';
import { trialLibraryBindings } from '../../evals/trial-recipe-libraries.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { runTaskLibraries } from '../../tasks/pinned-libraries.js';
import { normalizeWorkerSignal } from '../../tasks/worker-signals.js';
import { ensureWorkerContinuationReady } from '../continuation-ready.js';
import { explicitPiHarnessProfileForRun, modelQuestionsForRun } from '../launch-command.js';

import {
  callRecoveryLegacyEnsure,
  callRecoveryResume,
  type ResumeNativeWorkerOptions,
} from './host-skew-launch.js';
import { routeNativeExecution } from './node.js';
import {
  prepareAccountSwitch,
  recordRunAccount,
  settleSwitchReceipt,
  stopWorkerForAccountSwitch,
} from './worker-account-switch.js';
import { deliverContinuation } from './worker-continuation-delivery.js';
import { assertNativeWorkerSnapshot, nativeWorkerLiveStatus } from './worker-control.js';
import { NativeReviewerEmptyThreadError } from './worker-error.js';
import { prepareNativeWorkerLaunch } from './worker-launch.js';

function findActiveNativeFixContext(
  run: Run,
  purpose: ResumeNativeWorkerOptions['purpose'] | undefined,
): AgentContext | null {
  if (purpose === 'review' || purpose === 'ci-fix') return null;
  for (const role of ['review-fix', 'ci-fix'] as const) {
    const fix = selectAgentContext(run, { role });
    if (fix?.status === 'working' && fix.taskFile === run.activeTaskFile) return fix;
  }
  return null;
}

function isResumeOnlyPurpose(purpose: ResumeNativeWorkerOptions['purpose'] | undefined): boolean {
  return purpose === 'review-fix' || purpose === 'ci-fix' || purpose === 'handoff';
}

function assertHostLossResumable(run: Run | undefined): void {
  const wait = run?.waitingForOperator;
  if (run?.status !== 'monitoring' || wait?.cause !== 'native-host-stopped')
    throw new Error('Native worker recovery requires a run waiting after its native host stopped');
  if (wait.resumeBy && !(Date.now() < Date.parse(wait.resumeBy)))
    throw new Error(`The native worker could be resumed only until ${wait.resumeBy}`);
}

/** Run Resume preserves a live worker; a stopped worker resumes its exact saved conversation. */
export async function resumeNativeWorker(
  runId: string,
  options?: ResumeNativeWorkerOptions,
): Promise<void> {
  const slotId = getRun(runId)?.slotId;
  if (!slotId) throw new Error('Native worker recovery requires its owned slot');
  await ensureWorkerContinuationReady(slotId, runId);
  const release = acquireNativeWorkerRecovery(slotId);
  try {
    if (options?.purpose === 'host-loss') assertHostLossResumable(getRun(runId));
    await resumeNativeWorkerExclusive(runId, options);
  } finally {
    release();
  }
}

async function resumeNativeWorkerExclusive(
  runId: string,
  options: Parameters<typeof resumeNativeWorker>[1],
): Promise<void> {
  options?.assertCurrent?.();
  // Store writes mutate the run in place; recovery must retain its admission identity.
  const run = structuredClone(getRun(runId));
  // A tmux or default run owns no native worker except its native reviewer, which a
  // review relaunch or a WARM handoff of a stopped reviewer resumes (worker-control.ts
  // applies the same rule by role).
  const resumesReviewer =
    options !== undefined &&
    'contextId' in options &&
    Boolean(
      run?.agentContexts?.some(
        (context) => context.id === options.contextId && context.role === 'review',
      ),
    );
  if (
    !run ||
    (run.transport !== 'native' && options?.purpose !== 'review' && !resumesReviewer) ||
    isTerminalRunStatus(run.status) ||
    (!options && run.status !== 'paused') ||
    (options?.purpose === 'blocked-worker' && run.status !== 'blocked') ||
    !run.slotId
  )
    throw new Error('Native worker recovery requires a paused run with its owned slot');
  assertNativeRunOwner(run);
  const slotId = run.slotId;
  const context = selectAgentContext(
    run,
    options?.purpose === 'review' ||
      options?.purpose === 'handoff' ||
      options?.purpose === 'parking' ||
      options?.purpose === 'operator-message'
      ? { contextId: options.contextId }
      : { role: primaryRoleForFlow(run.flowType) },
  );
  if (options?.purpose === 'review' && context?.role !== 'review')
    throw new Error('Native reviewer recovery requires its exact reviewer context');
  const completion = options?.purpose === 'review' && options.commandId ? options : null;
  if (completion && run.status === 'paused')
    throw new Error('Native reviewer completion cannot continue a paused run');
  if (
    completion &&
    (context?.nativeCommandId !== completion.commandId ||
      context?.nativeCommandText !== completion.text)
  )
    throw new Error('Native reviewer completion instruction changed');
  const activeFix = findActiveNativeFixContext(run, options?.purpose);
  if (activeFix && resolveNativeContext(run, activeFix)?.owner.id !== context?.id)
    throw new Error('Active native fix no longer owns this worker');
  if (activeFix && !activeFix.nativeCommandText)
    throw new Error('Active native fix has no materialized instruction');
  let binding = context?.nativeSession;
  if (
    !context ||
    !binding?.generation ||
    binding.releasedAt ||
    (!binding.acceptedAt && options?.purpose !== 'handoff' && options?.purpose !== 'review') ||
    !context.runnerSessionId ||
    !context.runner ||
    !context.model ||
    !context.taskFile ||
    !binding.launchDigest ||
    !binding.safetyTier
  )
    throw new Error(
      'Native worker recovery requires its original task, accepted command and launch settings',
    );
  if (
    options?.purpose === 'handoff' &&
    (!binding.handoffFrom || !binding.handoffCompletedAt || binding.acceptedAt)
  )
    throw new Error(
      'Saved worker handoff requires a completed lease transfer before initial task delivery',
    );
  if (binding.handoffFrom && !binding.handoffCompletedAt)
    throw new Error('Reconcile the native task transfer before resuming monitoring');
  if (binding.stopUnconfirmedAt)
    throw new Error('Cannot resume native worker while stop intent is still unconfirmed');
  const sessionTarget = { sessionId: binding.sessionId, executionNodeId: binding.executionNodeId };
  const read = async () =>
    (await routeNativeExecution(binding!.ownerPrincipalId, Methods.NATIVE_SESSION_READ, {
      ...sessionTarget,
      limit: 1,
    })) as NativeSessionReadResult;
  const assertRunCurrent = () => {
    options?.assertCurrent?.();
    const current = getRun(runId);
    const currentContext = current?.agentContexts?.find((item) => item.id === context.id);
    const currentBinding = currentContext?.nativeSession;
    if (
      completion &&
      (currentContext?.nativeCommandId !== completion.commandId ||
        currentContext?.nativeCommandText !== completion.text)
    )
      throw new Error('Native reviewer completion instruction changed');
    if (
      !current ||
      current.status !== run.status ||
      current.engineState?.generation !== run.engineState?.generation ||
      current.activeTaskFile !== run.activeTaskFile ||
      current.taskFile !== run.taskFile ||
      current.branch !== run.branch ||
      current.slotId !== slotId ||
      currentBinding?.sessionId !== binding!.sessionId ||
      currentBinding.leaseId !== binding!.leaseId ||
      currentBinding.generation !== binding!.generation ||
      currentBinding.releasedAt
    )
      throw new Error('Native worker recovery ownership changed');
    assertNativeRunOwner(current);
  };
  const admit = async () => {
    const slot = await readSlotRow(slotId);
    assertRunCurrent();
    if (slot?.current_run_id !== runId || slot.phase === 'releasing')
      throw new Error('Native worker recovery ownership changed');
  };
  const save = async (patch: Partial<NativeWorkerSessionBinding>) => {
    await admit();
    const previousDigest = binding!.launchDigest;
    const saved = await upsertAgentContext(
      runId,
      context.role,
      { id: context.id },
      {
        mirrorIf: (slot) => slot.current_run_id === runId,
        resolvePatch: (latest) => {
          assertRunCurrent();
          if (
            !latest?.nativeSession ||
            latest.nativeSession.generation !== binding!.generation ||
            latest.nativeSession.leaseId !== binding!.leaseId ||
            latest.nativeSession.launchDigest !== binding!.launchDigest ||
            latest.nativeSession.releasedAt
          )
            throw new Error('Native worker recovery binding changed');
          return { nativeSession: { ...latest.nativeSession, ...patch }, target: null };
        },
      },
    );
    binding = structuredClone(saved!.nativeSession!);
    const latestRun = getRun(runId)!;
    const handle = latestRun.park?.recoveryHandle;
    if (
      patch.launchDigest &&
      patch.launchDigest !== previousDigest &&
      handle?.version === 2 &&
      handle.nativeSessionId === binding.sessionId &&
      handle.leaseId === binding.leaseId &&
      handle.launchDigest === previousDigest
    ) {
      updateRun(runId, {
        park: {
          ...latestRun.park!,
          recoveryHandle: { ...handle, launchDigest: patch.launchDigest },
        },
      });
    }
    await persistRunNow(getRun(runId)!, 'native worker recovery');
  };
  await admit();
  let snapshot = await read();
  await admit();
  const verify = (info: NativeSessionInfo) => {
    assertNativeWorkerSnapshot(
      { ...binding!, generation: info.generation },
      { ...snapshot, session: info },
    );
    if (info.nativeSessionId !== context.runnerSessionId)
      throw new Error('Native recovery returned a different saved conversation');
    if (
      info.generation !== binding!.generation &&
      binding!.recovery?.fromGeneration !== binding!.generation
    )
      throw new Error('Native worker generation changed without a recorded recovery intent');
  };
  verify(snapshot.session);
  if (
    context.role === 'review' &&
    !completion &&
    snapshot.session.nativeSessionHasInput === false &&
    snapshot.session.processStopped === true &&
    ['closed', 'failed'].includes(snapshot.session.state) &&
    snapshot.pendingRequests.length === 0
  ) {
    // Input intent is journaled before the runner write. Explicit false is proof of
    // no user context; missing evidence or uncertain delivery must keep the guard.
    throw new NativeReviewerEmptyThreadError();
  }
  if (!binding.acceptedAt && options?.purpose !== 'handoff')
    throw new Error(
      'Native worker recovery requires its original task, accepted command and launch settings',
    );
  if (completion && snapshot.session.processStopped && !snapshot.session.capabilities.resume)
    throw new Error('Native reviewer completion cannot resume this saved conversation');
  const monitorOutputs = run.steps.find((step) => step.name === 'monitor')?.outputs;
  const heldSignal = normalizeWorkerSignal(monitorOutputs?.workerSignal);
  const continueHeld =
    !options &&
    monitorOutputs?.reason === 'interactive-worker-operator-owned' &&
    heldSignal.ok &&
    ['blocked', 'failed'].includes(heldSignal.signal.status);
  const continueLive =
    (continueHeld || Boolean(completion) || options?.purpose === 'operator-message') &&
    snapshot.session.state === 'idle' &&
    !snapshot.session.processStopped;
  const explicitCommandId =
    completion?.commandId ??
    (options?.purpose === 'blocked-worker' ||
    options?.purpose === 'parking' ||
    options?.purpose === 'account-switch' ||
    options?.purpose === 'operator-message'
      ? options.commandId
      : undefined);
  if (explicitCommandId) {
    const commandId = explicitCommandId;
    if (binding.recovery && binding.recovery.commandId !== commandId)
      throw new Error('Another native worker recovery must be reconciled first');
    const receipt = snapshot.commands.find((command) => command.commandId === commandId);
    if (receipt?.accepted) {
      if (completion)
        await save({
          recovery: undefined,
          commandId: completion.commandId,
          generation: snapshot.session.generation,
          acceptedAt: binding.recovery?.requestedAt ?? binding.acceptedAt,
          closedAt: snapshot.session.processStopped ? new Date().toISOString() : undefined,
        });
      else if (binding.recovery) await save({ recovery: undefined });
      return;
    }
    if (
      options?.purpose === 'blocked-worker' &&
      !binding.recovery &&
      !snapshot.session.processStopped
    )
      throw new Error(
        ['closed', 'failed'].includes(snapshot.session.state)
          ? `Native worker cleanup is unconfirmed. Verify that its descendants have stopped, then run farmslot run resume ${runId} --confirm-stopped`
          : 'Native worker is still running; use its input controls to continue',
      );
  }
  if (options?.purpose === 'account-switch' && !binding.recovery) {
    snapshot = await stopWorkerForAccountSwitch(binding, snapshot, options.failedCommandId);
    await admit();
  }
  if (!binding.recovery && nativeWorkerLiveStatus(snapshot) === 'working' && !continueLive) {
    if (options?.purpose === 'parking')
      throw new Error('Live parked worker has no continuation receipt or recovery intent');
    return;
  }
  if (
    binding.recovery?.continueLive &&
    snapshot.session.processStopped &&
    ['closed', 'failed'].includes(snapshot.session.state)
  ) {
    const receipt = snapshot.commands.find(
      (command) => command.commandId === binding!.recovery!.commandId,
    );
    if (receipt?.accepted) {
      // Reconcile the accepted continuation once. Monitoring consumes its fresh
      // terminal signal or presents the stopped-worker recovery decision.
      await save({ recovery: undefined });
      return;
    }
    // The process died before delivery. Recover its saved conversation with the
    // same command ID; an uncertain existing receipt still prevents resending.
    await save({ recovery: { ...binding.recovery, continueLive: undefined } });
  }
  if (!binding.recovery) {
    if (
      !continueLive &&
      (!['closed', 'failed'].includes(snapshot.session.state) || !snapshot.session.processStopped)
    )
      throw new Error(
        'Native worker cleanup is unconfirmed; recovery cannot launch another process',
      );
    await save({
      recovery: {
        fromGeneration: binding.generation!,
        ...(completion ? { requestedAt: new Date().toISOString() } : {}),
        commandId: continueHeld
          ? createHash('sha256')
              .update(
                JSON.stringify([
                  runId,
                  context.id,
                  binding.leaseId,
                  binding.recoveryEpoch ?? 0,
                  heldSignal.signal,
                ]),
              )
              .digest('hex')
          : (explicitCommandId ??
            (options?.purpose === 'handoff' ? binding.commandId : randomUUID())),
        ...(options?.purpose === 'account-switch' ? { accountSwitch: options.accountSwitch } : {}),
        ...(continueLive ? { continueLive: true } : {}),
        ...(continueHeld
          ? {
              text: `First run ${shellQuote(path.posix.join(path.posix.dirname(context.taskFile), 'mark'))} start to begin a fresh signal attempt. Continue the current task in ${context.taskFile}. Preserve completed work and do not repeat completed steps.`,
            }
          : {}),
        ...(options?.purpose === 'review' ||
        options?.purpose === 'parking' ||
        options?.purpose === 'operator-message'
          ? { text: options.text }
          : activeFix
            ? {
                contextId: activeFix.id,
                text: `${activeFix.nativeCommandText}\nContinue this fix pass. Preserve completed work and do not repeat completed steps.`,
              }
            : isResumeOnlyPurpose(options?.purpose)
              ? { resumeOnly: true }
              : {}),
      },
    });
  }
  const intent = binding.recovery!;
  const rawVars = await loadSlotVars(slotId);
  const vars = { ...rawVars, remoteRepo: await slotRealpath(rawVars, rawVars.remoteRepo) };
  if (!executionNodeMatchesSlot(vars, binding.executionNodeId))
    throw new Error('Native recovery execution node changed');
  const projectVars = await loadProjectVars(run.project);
  const launchInput: Parameters<typeof prepareNativeWorkerLaunch>[0] = {
    role: context.role,
    reviewValidationDepth: context.reviewValidationDepth,
    modelQuestions: modelQuestionsForRun(run),
    harnessProfileId: explicitPiHarnessProfileForRun(run, context.runner),
    vars,
    taskLibraries: runTaskLibraries(run),
    ...trialLibraryBindings(run, vars, context.role),
    ...blindNativeRole(run, context.role),
    project: projectVars.projectJson,
    projectVars,
    runner: context.runner,
    model: context.model,
    taskDir: path.posix.dirname(context.taskFile),
    sessionId: binding.sessionId,
    leaseId: binding.leaseId,
    effort: binding.effort ?? 'auto',
    safetyTier: binding.safetyTier!,
    accountLabel: binding.accountLabel,
    privacyTier: run.privacyTier,
    profile: binding.profile,
    executionNodeId: binding.executionNodeId,
    stateDirectory: binding.stateDirectory,
    prepareAccount: false,
    domain: resolveEffectiveDomain(run.domain, vars.domain),
  };
  const prepared =
    options?.purpose === 'handoff' && options.launch
      ? { launch: options.launch }
      : await prepareNativeWorkerLaunch(launchInput);
  const digest = nativeWorkerLaunchDigest(prepared.launch);
  verify(snapshot.session);
  if (
    prepared.launch.leaseId !== binding.leaseId ||
    !binding.launchDigest ||
    (!nativeWorkerLaunchMatchesDigest(binding.launchDigest, prepared.launch) &&
      !(
        prepared.launch.reviewerEnvironmentKeys &&
        !binding.launchDigest.startsWith('reviewer-v1:') &&
        snapshot.session.workerLaunchDigest === digest
      )) ||
    (snapshot.session.cwd !== vars.remoteRepo &&
      !(
        options?.purpose === 'parking' &&
        options.relocation?.fromCwd === snapshot.session.cwd &&
        binding.stateDirectory
      ))
  )
    throw new Error('Native recovery launch settings changed; restart the task explicitly');
  const change = await prepareAccountSwitch(binding, prepared.launch, launchInput);
  const launch = change?.launch ?? prepared.launch;
  if (
    intent.accountSwitch &&
    snapshot.session.processStopped &&
    snapshot.session.generation !== intent.fromGeneration &&
    !snapshot.commands.some(({ commandId }) => commandId === intent.commandId)
  ) {
    // The host moved the worker, but its process ended before the continuation: start it again.
    if (change) recordRunAccount(runId, change);
    await save({
      generation: snapshot.session.generation,
      ...change?.binding,
      closedAt: new Date().toISOString(),
      recovery: { ...intent, fromGeneration: snapshot.session.generation },
    });
    return resumeNativeWorkerExclusive(runId, options);
  }
  if (snapshot.session.generation === intent.fromGeneration && !intent.continueLive) {
    if (!snapshot.session.processStopped)
      throw new Error('Previous native process has not confirmed cleanup');
    const { admitWorkerLaunch } =
      context.role === 'review'
        ? { admitWorkerLaunch: null }
        : await import('../../run-engine/worker-launch-preflight.js');
    const assertPreflightCurrent = !admitWorkerLaunch
      ? async () => {}
      : await admitWorkerLaunch({
          runId,
          vars,
          environment: launch.environment,
          assertCurrent: assertRunCurrent,
        });
    const { enforceDispatchPressureGate } = await import('../../methods/dispatch/execute.js');
    await enforceDispatchPressureGate({
      machine: vars.machine,
      runId,
      run,
      attemptKey: `native-resume:${runId}:${intent.commandId}`,
      deps: {
        persistRun: async (id, patch) => {
          assertRunCurrent();
          await persistRunNow(updateRun(id, patch), 'native resume pressure admission');
        },
      },
    });
    await admit();
    await save({
      recovery: { ...intent, requestedAt: intent.requestedAt ?? new Date().toISOString() },
    });
    await admit();
    await assertPreflightCurrent();
    const resumeParams = {
      ...sessionTarget,
      ...nativeProfileSessionParams(binding.profile),
      generation: intent.fromGeneration,
      commandId: intent.commandId,
      resumeSessionId: context.runnerSessionId,
      runner: context.runner,
      model: context.model,
      resultSchema: binding.resultSchema,
      cwd: vars.remoteRepo,
      launch,
      ...change?.resumeParams,
      ...(options?.purpose === 'parking' && options.relocation
        ? { relocation: options.relocation }
        : {}),
    };
    const resumed = await callRecoveryResume({
      runId,
      binding,
      params: resumeParams,
      options,
      completion: Boolean(completion),
      checkCancel: assertRunCurrent,
      assertCurrent: async () => {
        await admit();
        await assertPreflightCurrent();
      },
    });
    verify(resumed.session);
    snapshot = { ...snapshot, session: resumed.session };
  }
  if (snapshot.session.generation === intent.fromGeneration && !intent.continueLive)
    throw new Error('Native recovery did not establish a new process generation');
  // A live legacy session may need an idempotent ENSURE to commit its identity upgrade.
  if (
    intent.continueLive &&
    prepared.launch.reviewerEnvironmentKeys &&
    binding.launchDigest !== digest &&
    snapshot.session.workerLaunchDigest !== digest
  ) {
    await admit();
    const ensured = await callRecoveryLegacyEnsure({
      runId,
      binding,
      runner: context.runner,
      model: context.model,
      cwd: vars.remoteRepo,
      launch: prepared.launch,
      options,
      checkCancel: assertRunCurrent,
      assertCurrent: admit,
    });
    verify(ensured.session);
    snapshot = { ...snapshot, session: ensured.session };
  }
  const confirmedDigest =
    snapshot.session.workerLaunchDigest === digest ? digest : binding.launchDigest;
  if (
    snapshot.session.generation !== binding.generation ||
    confirmedDigest !== binding.launchDigest
  ) {
    if (change) recordRunAccount(runId, change);
    await save({
      generation: snapshot.session.generation,
      launchDigest: confirmedDigest,
      ...change?.binding,
      ...(snapshot.session.generation !== binding.generation
        ? { closedAt: snapshot.session.processStopped ? new Date().toISOString() : undefined }
        : {}),
    });
  }
  if (
    !['idle', 'running', 'waiting'].includes(snapshot.session.state) ||
    snapshot.session.processStopped
  )
    throw new Error(
      'Native recovery has not produced a live session; inspect its recorded state before retrying',
    );
  await admit();
  if (intent.resumeOnly) {
    await save({ recovery: undefined });
    return;
  }
  await deliverContinuation(
    binding,
    {
      ...sessionTarget,
      generation: binding.generation,
      leaseId: binding.leaseId,
      commandId: intent.commandId,
      text:
        intent.text ??
        `Continue the current task in ${context.taskFile}. Preserve completed work and do not repeat completed steps.`,
    },
    read,
    Boolean(completion),
  );
  if (intent.contextId) {
    await admit();
    const targetRole =
      getRun(runId)?.agentContexts?.find((item) => item.id === intent.contextId)?.role ??
      'review-fix';
    await upsertAgentContext(
      runId,
      targetRole,
      { id: intent.contextId },
      {
        mirrorIf: (slot) => slot.current_run_id === runId,
        resolvePatch: (latest) => {
          assertRunCurrent();
          if (
            !latest ||
            latest.taskFile !== run.activeTaskFile ||
            resolveNativeContext(getRun(runId)!, latest)?.owner.id !== context.id
          )
            throw new Error('Native fix changed during recovery');
          return { nativeCommandId: intent.commandId, nativeCommandText: intent.text };
        },
      },
    );
    await persistRunNow(getRun(runId)!, 'native fix resumed instruction');
  }
  if (intent.accountSwitch) settleSwitchReceipt(runId, intent.accountSwitch);
  await save({
    recovery: undefined,
    ...(completion ? { acceptedAt: intent.requestedAt ?? new Date().toISOString() } : {}),
    ...(options?.purpose === 'review' ? { commandId: intent.commandId } : {}),
  });
}
