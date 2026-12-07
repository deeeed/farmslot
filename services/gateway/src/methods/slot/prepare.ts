import { randomUUID } from 'node:crypto';
import { open as fsOpen, stat as fsStat } from 'node:fs/promises';
import path from 'node:path';

import { type FSWatcher, watch as chokidarWatch } from 'chokidar';

import {
  DEFAULT_BRANCH,
  isTerminalRunStatus,
  nativeWorkerBindingIsHeld,
  type PreparePhase,
  READINESS_RECORD,
  type ReadinessRecord,
  SLOT_DESTRUCTIVE_OPS,
  type SlotPrepareParams,
  type TempScrubReceipt,
} from '@farmslot/protocol';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';
import { loadMachineSlots, resolveEffectiveDomain } from '@farmslot/slot-config';

import { withFarmGitConfig } from '../../core/farm-git.js';
import {
  execOnSlot,
  expandTemplate,
  farmslotRoot,
  getProjectField,
  getProjectFieldRaw,
  isLocal,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  readSlotField,
  readSlotRow,
  SLOT_PHASE_RELEASING,
  slotFileExists,
  slotReadFile,
  type SlotVars,
  updateSlotStatus,
  withProjectMachineEnv,
} from '../../core/index.js';
import { assertNoNativeWorkerRecovery } from '../../core/native-worker-exclusion.js';
import { slotReadFileIfExists } from '../../core/slot-io.js';
import { assertStorageVolumePresent } from '../../core/storage-volume.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';
import { farmCommandRootsForSlot } from '../../fleet/farm-paths.js';
import { excludeSlotScaffolding } from '../../fleet/slot-scaffolding.js';
import { waitForSlotGitIndex } from '../../host-services/parked-work.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  normalizeSkillsSourceOverrideInput,
  resolveSkillsSourceOverride,
  type RunSkillsSourceOverride,
  skillsOverrideEnv,
  verifyResolvedSkillsSourceOverride,
} from '../../host-services/skills-source-override.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import {
  assertNoOperatorCollision,
  assertNoSiblingCollision,
  operatorPortsFromEnv,
  renderEnvPorts,
  resolveSandboxPorts,
  siblingPortsFromDevServer,
} from '../../prepare/farmslot-port-provisioning.js';
import { projectPinsPrepare } from '../../projects/pinned-prepare-policy.js';
import { farmslotRuntimeLogDir } from '../../projects/repo-root.js';
import { assertStartRefWorkBranchIsLocalOnly } from '../../projects/start-ref-policy.js';
import {
  resolveStartRefInRepo,
  type StartRefResolution,
} from '../../projects/start-ref-resolution.js';
import { executeEvalHarnessLifecycle } from '../../run-engine/eval-harness-lifecycle.js';
import {
  restoreParkedBranch,
  slotGitMutations,
} from '../../run-lifecycle/validation-run-commits.js';
import {
  assertNativeSlotReplacementOwner,
  retireNativeWorkersForSlot,
} from '../../runners/native/worker.js';
import { NativeWorkerOperationUncertainError } from '../../runners/native/worker-error.js';
import { getRun, getRunWithArchived } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { withSlotSources } from '../../sources/runtime.js';
import { gatewayChokidarOptions } from '../../utils/chokidar-options.js';

import { runFixtureSync } from './fixtures.js';
import {
  CLEAR_INDEX_FLAGS_COMMAND,
  CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND,
  FETCH_MAINTENANCE_COMMAND,
  gitMaintenanceNotes,
  recreateBranchCommand,
  REFRESH_INDEX_AND_UNLOCK_COMMAND,
} from './git-cleanup-commands.js';
import {
  checkCommitSigning,
  gitIdentityConfigPath,
  loadGitIdentity,
  syncGitIdentity,
} from './git-identity.js';
import {
  checkPrepareArtifactReceipt,
  deleteStaleReceipt,
  parseJsonObject,
  PREPARE_ARTIFACT_RECEIPT,
  receiptRefusal,
  resolvePinnedProfile,
  sourceBuildRefusal,
} from './pinned-prepare.js';
import { bindRunToSlot } from './prepare-bind.js';
import {
  buildDevServerPortCleanup,
  clearStalePrepareProcess,
  ensureSlotReachable,
  PREPARE_DEPS_TIMEOUT_MS,
  PREPARE_PREFLIGHT_TIMEOUT_MS,
  prepareIdentityPath,
  prepareSilenceNotice,
  runPrepareCommand,
} from './prepare-command.js';
import { checkPrepareDevice } from './prepare-device.js';
import { openDevServerLogTailWindow, resolveDevServerLogPath } from './prepare-devserver-log.js';
import { createPrepareGitTimer } from './prepare-git-timing.js';
import { verifyPrepareHealth } from './prepare-health.js';
import { prepareHookEnvExports } from './prepare-hook-env.js';
import {
  isLockfile,
  LOCKFILE_DRIFT_FALLBACK_MARKER,
  lockfileDrift,
  lockfileDriftAllowed,
  lockfileRewrittenCommand,
  readLogTail,
} from './prepare-lockfile-drift.js';
import {
  buildDepsSentinelWriteCommand,
  checkPrepareRequirement,
  expandPrepareProfileHook,
  type ResolvedPrepareProfile,
  selectPrepareProfile,
} from './prepare-profile.js';
import { assertRunMatchesSlotProject, withRunPrepareContext } from './prepare-run-context.js';
import { syncPrepareFixtures } from './prepare-runtime-context.js';
import {
  acquirePrepareSentinel,
  type PrepareSentinelLock,
  releasePrepareSentinel,
  startPrepareSentinelHeartbeat,
} from './prepare-sentinel.js';
import { createPrepareStream, type PrepareStream } from './prepare-stream.js';
import {
  buildChangedPathsCommand,
  buildDirtyPathsCommand,
  buildTrackedFilesSnapshotCommand,
  changedSubmodules,
  changedTrackedFiles,
  parseNulPaths,
  parseTrackedFilesSnapshot,
  snapshotsEqual,
  trackedFilesChangedMessage,
  type TrackedFilesSnapshot,
} from './prepare-tracked-files.js';
import { checkProjectPrerequisites } from './prerequisites.js';
import {
  activePrepareAborts,
  activePrepareSessions,
  activePrepareSlots,
  applySelectedApp,
  type EventEmitter,
  type PrepareCommandError,
  RECOVER_HINT,
  sanitizePhaseName,
  type SlotPrepareInternalOptions,
  type SlotPrepareResult,
} from './shared.js';
import {
  assertSlotNotOperatorRoot,
  detectLinkedWorktree,
  remoteBranchRefspec,
  resetSlotRepoToIdle,
  resolvePrepareMergeMainStrategy,
  shouldSoftFailPrepareIntegration,
  worktreeBaseResetRef,
} from './slot-tracking.js';
import {
  scrubTempForRun,
  shouldScrubTempForRun,
  tempScrubLines,
  tempScrubReceipt,
  tempScrubSummary,
} from './temp-scrub.js';
import { assertPublishedPrepareBranchContained } from './unmerged-work.js';

export { type PrepareHealthCommands, verifyPrepareHealth } from './prepare-health.js';
export { isLinkedGitWorktreeMarker, worktreeBaseResetRef } from './slot-tracking.js';

async function assertWorkspaceRecoverySettled(
  slotId: string,
  duringRelease?: boolean,
): Promise<void> {
  // Recovery's internal release path already validates its owner and epoch.
  if (!duringRelease && (await readSlotRow(slotId))?.workspace_recovery)
    throw new Error(`Slot recovery must be retried through slot.refresh. ${RECOVER_HINT}`);
}

export async function slotPrepare(
  params: SlotPrepareParams,
  emit: EventEmitter,
  signal?: AbortSignal,
  opts?: SlotPrepareInternalOptions,
): Promise<SlotPrepareResult> {
  await assertWorkspaceRecoverySettled(params.slotId, opts?.duringRelease);
  // A prepare for a run takes that run's context: the first of runId / bindRunId naming a live run.
  const run = [params.runId, params.bindRunId]
    .map((id) => (id ? getRun(id) : undefined))
    .find((found) => found !== undefined);
  const explicitCallerSkillsOverride =
    params.skillsSourceOverride !== undefined || params.skillsRef !== undefined;
  const boundSkillsOverride = opts?.resolvedSkillsOverride ?? run?.skillsSourceOverride;
  const forRun = withRunPrepareContext(params, run);
  // Do not spread `opts`: callers pass live getters such as `get blindRepoKey()`.
  return withSlotSources(params.slotId, () =>
    slotPrepareWithSources(
      forRun,
      emit,
      signal,
      opts,
      explicitCallerSkillsOverride,
      boundSkillsOverride,
    ),
  );
}

async function slotPrepareWithSources(
  params: SlotPrepareParams,
  emit: EventEmitter,
  signal?: AbortSignal,
  opts?: SlotPrepareInternalOptions,
  explicitCallerSkillsOverride = false,
  boundSkillsOverride?: RunSkillsSourceOverride,
): Promise<SlotPrepareResult> {
  if (activePrepareSlots.has(params.slotId)) {
    throw new Error(`Slot ${params.slotId} is already preparing`);
  }
  assertNoNativeWorkerRecovery(params.slotId);
  activePrepareSlots.add(params.slotId);
  let settle = () => {};
  const requestId = params.requestId ?? `prepare-${randomUUID()}`;
  const stream = createPrepareStream(emit, {
    slotId: params.slotId,
    requestId,
    startTime: Date.now(),
  });
  let prepareError: unknown;
  let sentinel: PrepareSentinelLock | null = null;
  try {
    const stop = new AbortController();
    activePrepareAborts.set(params.slotId, {
      runId: params.runId,
      abort: () => stop.abort(),
      settled: new Promise<void>((resolve) => (settle = resolve)),
    });
    const prepareSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    // A release reads the registry once; a prepare registered after that
    // read is refused here, because the release already fenced the slot.
    if (
      !opts?.duringRelease &&
      (await readSlotField(params.slotId, 'phase')) === SLOT_PHASE_RELEASING
    ) {
      throw new Error(
        `Slot ${params.slotId} is being released; prepare it once the release finishes`,
      );
    }
    // The engine prepares only a slot its run still holds: a cancel may already have released
    // it, and the picker may have handed it to another run. Other callers (load-run binding)
    // name the run for its context (flow, domain, app; see slotPrepare) and keep their existing
    // ownership checks.
    if (params.runId && opts?.requireRunOwnership) {
      const row = await readSlotRow(params.slotId);
      // A run evicted from the live store is read from the archive: it has ended too.
      const owner = getRun(params.runId) ?? (await getRunWithArchived(params.runId));
      if (
        !row ||
        (row.current_run_id !== params.runId && row.handoff_run_id !== params.runId) ||
        (owner && isTerminalRunStatus(owner.status))
      )
        throw new Error(
          `Slot ${params.slotId} no longer belongs to run ${params.runId.slice(0, 8)}; refusing to prepare it`,
        );
    }
    await assertWorkspaceRecoverySettled(params.slotId, opts?.duringRelease);
    const vars = await loadSlotVars(params.slotId);
    // Every live run the prepare names must be of the slot's project, before any phase.
    for (const id of new Set([params.runId, params.bindRunId])) {
      const named = id ? getRun(id) : undefined;
      if (named) assertRunMatchesSlotProject(named, params.slotId, vars.projectName);
    }
    if (isLocal(vars.host, vars.machine)) assertStorageVolumePresent(vars.remoteRepo);
    // Prepare runs `git reset --hard origin/<branch>` + `git clean -fd` on the
    // slot repo — never against the gateway's own operator root.
    await assertSlotNotOperatorRoot(vars, SLOT_DESTRUCTIVE_OPS.prepare);
    const selectedApp = await applySelectedApp(vars, params.app);
    let projectVars: ProjectVars | undefined;
    try {
      projectVars = await loadProjectVars(vars.projectName);
    } catch (error) {
      // No project config: retain default prepare behavior, except for a pinned
      // run, which would otherwise read as a project that takes no part and run
      // on whatever build the slot has.
      if (opts?.pinned) {
        throw new Error(
          `A pinned comparison run cannot prepare: the config of project ${vars.projectName} failed to load (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    assertNativeSlotReplacementOwner(params.slotId, params.runId);
    const preparingRun = params.runId ? getRun(params.runId) : null;
    if (preparingRun?.transport === 'native') {
      assertNativeRunOwner(preparingRun);
      if (preparingRun.slotId !== params.slotId)
        throw new Error('Native run is assigned to another slot');
      if (
        preparingRun.agentContexts?.some((context) =>
          nativeWorkerBindingIsHeld(context.nativeSession),
        )
      )
        throw new NativeWorkerOperationUncertainError(
          'handoff',
          'Stop the owned native worker before preparing its workspace.',
          undefined,
        );
    }
    // Validate any per-run or direct Skills override before acquiring the sentinel
    // or retiring an existing native worker so a refusal has zero replacement side effects.
    const effectiveBoundSkillsOverride = boundSkillsOverride ?? opts?.resolvedSkillsOverride;
    let resolvedSkillsOverride: RunSkillsSourceOverride | undefined;
    if (effectiveBoundSkillsOverride && !explicitCallerSkillsOverride) {
      assertSkillsOverrideSlotHostCompatible(vars, effectiveBoundSkillsOverride);
      await assertSkillsOverrideDisjointFromSlotRepo(vars.remoteRepo, effectiveBoundSkillsOverride);
      resolvedSkillsOverride = await verifyResolvedSkillsSourceOverride(
        effectiveBoundSkillsOverride,
      );
    } else {
      const skillsOverrideInput = normalizeSkillsSourceOverrideInput(params);
      if (skillsOverrideInput) {
        assertSkillsOverrideSlotHostCompatible(vars, {
          resolvedPath:
            skillsOverrideInput.path ?? skillsOverrideInput.ref ?? 'local-skills-override',
        });
        if (skillsOverrideInput.path) {
          await assertSkillsOverrideDisjointFromSlotRepo(vars.remoteRepo, {
            resolvedPath: skillsOverrideInput.path,
          });
        }
        resolvedSkillsOverride = await resolveSkillsSourceOverride(skillsOverrideInput, {
          baseSkillsDir: vars.machineEnv?.METAMASK_SKILLS_DIR,
        });
        assertSkillsOverrideSlotHostCompatible(vars, resolvedSkillsOverride);
        await assertSkillsOverrideDisjointFromSlotRepo(vars.remoteRepo, resolvedSkillsOverride);
        if (
          effectiveBoundSkillsOverride &&
          (resolvedSkillsOverride.resolvedSha !== effectiveBoundSkillsOverride.resolvedSha ||
            resolvedSkillsOverride.dirty !== effectiveBoundSkillsOverride.dirty ||
            resolvedSkillsOverride.digest !== effectiveBoundSkillsOverride.digest)
        ) {
          throw new Error(
            `Explicit slot.prepare Skills override (${resolvedSkillsOverride.resolvedSha}, digest ${resolvedSkillsOverride.digest}) does not match run binding (${effectiveBoundSkillsOverride.resolvedSha}, digest ${effectiveBoundSkillsOverride.digest}); refusing fail-closed.`,
          );
        }
      }
    }
    if (vars.slotEnabled) {
      const prerequisites = await checkProjectPrerequisites(
        vars,
        projectVars?.projectJson ?? {},
        projectVars,
        resolveEffectiveDomain(params.domain, vars.domain),
      );
      if (prerequisites) {
        stream.step('prerequisites', prerequisites.detail);
        if (prerequisites.status === 'fail') throw new Error(prerequisites.detail);
      }
    }
    sentinel = await acquirePrepareSentinel(vars, params);
    if (sentinel) startPrepareSentinelHeartbeat(sentinel);
    await retireNativeWorkersForSlot(params.slotId, params.runId);
    const result = await slotPrepareInner(
      params,
      { vars, projectVars, selectedApp, resolvedSkillsOverride },
      stream,
      prepareSignal,
      opts,
    );
    if (!result.prepared) {
      stream.complete(1, `Slot ${params.slotId} is disabled`);
    } else {
      stream.complete(0);
    }
    return { ...result, requestId };
  } catch (error) {
    prepareError = error;
    stream.complete(1, (error as Error).message);
    throw error;
  } finally {
    try {
      if (sentinel) await releasePrepareSentinel(sentinel, prepareError);
    } finally {
      activePrepareSlots.delete(params.slotId);
      activePrepareAborts.delete(params.slotId);
      settle();
      // Belt-and-suspenders: stream.complete() already clears this, but guard
      // against any path that throws before complete() runs so the reattach
      // buffer can't go stale.
      activePrepareSessions.delete(params.slotId);
    }
  }
}

export async function readPrepareLogTailChunk(
  logFilePath: string,
  offset: number,
): Promise<{ offset: number; output: string }> {
  const fh = await fsOpen(logFilePath, 'r');
  try {
    const st = await fh.stat();
    const start = st.size < offset ? 0 : offset;
    if (st.size <= start) {
      return { offset: start, output: '' };
    }
    const buf = Buffer.alloc(st.size - start);
    await fh.read(buf, 0, buf.length, start);
    return { offset: st.size, output: buf.toString('utf-8') };
  } finally {
    await fh.close();
  }
}

interface PrepareProjectContext {
  vars: SlotVars;
  projectVars?: ProjectVars;
  selectedApp: string;
  resolvedSkillsOverride?: RunSkillsSourceOverride;
}

async function slotPrepareInner(
  params: SlotPrepareParams,
  context: PrepareProjectContext,
  stream: PrepareStream,
  signal?: AbortSignal,
  opts?: SlotPrepareInternalOptions,
): Promise<Omit<SlotPrepareResult, 'requestId'>> {
  const { vars, projectVars, selectedApp } = context;
  const checkAborted = () => {
    if (signal?.aborted) throw new Error('Prepare cancelled');
  };
  if (!vars.slotEnabled) {
    stream.step('skip', `Slot ${params.slotId} is disabled`);
    return { prepared: false };
  }

  const projectJson = projectVars?.projectJson ?? {};
  const defaultBranch = getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH;
  const devServerName = getProjectField(projectJson, 'health.dev_server_name') || 'DevServer';
  const readyIndicator = getProjectField(projectJson, 'health.ready_indicator');
  const projectTimeoutMs = (field: string, fallbackMs: number): number => {
    const raw = getProjectFieldRaw(projectJson, field);
    const seconds = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallbackMs;
  };
  const depsTimeoutMs = projectTimeoutMs('timeouts.prepare_deps_s', PREPARE_DEPS_TIMEOUT_MS);
  const preflightTimeoutMs = projectTimeoutMs(
    'timeouts.prepare_preflight_s',
    PREPARE_PREFLIGHT_TIMEOUT_MS,
  );
  const branch = params.branch || '';
  // A QA ref or range scope has no branch: its frozen head is checked out detached.
  if (opts?.startRef && !branch && params.flowType !== 'qa') {
    throw new Error('startRef prepare requires a work branch');
  }

  if (params.bindRunId && params.bindOnly) {
    stream.step('bind-only', 'Branch already matches — skipping prepare phases');
    await bindRunToSlot(params, vars, stream.step.bind(stream));
    if (branch) {
      await updateSlotStatus(params.slotId, { branch });
    }
    return {
      prepared: true,
      profile: {
        selected: 'bind-only',
        ...(params.prepareProfile ? { requested: params.prepareProfile } : {}),
        fallbacks: [],
      },
    };
  }
  // Tmux prepare window label — short run id when present so the window name
  // (e.g. `prepare-3308c99d-deps`, `prepare-3308c99d-preflight`) maps directly
  // to the run-detail page. Falls back to a timestamp for manual `cdp.mjs
  // gateway slot.prepare` invocations that aren't tied to a run.
  const windowLabel = params.runId ? params.runId.slice(0, 8) : undefined;
  const mergeMain = params.mergeMain ?? false;
  const forceNewBranch = params.forceNewBranch ?? false;
  let resolvedStartRef: StartRefResolution | undefined;
  let resolvedStackBase: StartRefResolution | undefined;
  let branchCreatedFromBase = false;
  // The work branch was on origin when prepare checked it out: an existing PR branch.
  let workBranchPublished = false;
  let replayBranchOnOrigin: boolean | undefined;
  // Lockfiles the deps phase rewrote on a PR branch, for the worker to commit.
  let lockfilesRewritten: string[] = [];
  const runtimeDir = projectVars?.runtimeDir || '.agent';
  const effectiveDomain = resolveEffectiveDomain(params.domain, vars.domain);
  const skillsEnv = context.resolvedSkillsOverride
    ? skillsOverrideEnv(context.resolvedSkillsOverride)
    : undefined;
  const effectiveVars: SlotVars =
    skillsEnv && Object.keys(skillsEnv).length > 0
      ? { ...vars, machineEnv: { ...vars.machineEnv, ...skillsEnv } }
      : vars;
  const applyCommandEnv = (command: string) =>
    withProjectMachineEnv(command, effectiveVars, projectJson, projectVars, effectiveDomain);
  const slotIsLocal = isLocal(vars.host, vars.machine);
  const prepareLogDir = slotIsLocal
    ? path.join(vars.remoteRepo, runtimeDir, 'prepare-logs')
    : path.join(farmslotRuntimeLogDir, `prepare-${params.slotId}`);
  const phaseLog = (name: string) => path.join(prepareLogDir, `${sanitizePhaseName(name)}.log`);

  // The harness readiness record (`sandbox.json`, written by `mm-harness
  // prepare` at the end of a preflight) lives in the slot runtime dir. Persist
  // what it says on the slot status whether the preflight passed or failed, so
  // a failed prepare never leaves an older green record visible. Absent means
  // the harness wrote none for this checkout; a malformed one must surface.
  const persistReadiness = async (): Promise<ReadinessRecord | null> => {
    const readinessPath = path.posix.join(vars.remoteRepo, runtimeDir, READINESS_RECORD);
    let readiness: ReadinessRecord | null = null;
    if (await slotFileExists(vars, readinessPath)) {
      const parsed: unknown = JSON.parse(await slotReadFile(vars, readinessPath));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (parsed as { schemaVersion?: unknown }).schemaVersion !== 1 ||
        !Array.isArray((parsed as { steps?: unknown }).steps)
      ) {
        throw new Error(`${readinessPath} is not a schemaVersion 1 readiness record`);
      }
      readiness = parsed as ReadinessRecord;
      step(
        'health',
        `Harness readiness record: ${readiness.ready ? 'ready' : 'not ready'} (${readiness.harness.name}@${readiness.harness.version})`,
      );
    }
    await updateSlotStatus(params.slotId, { readiness });
    return readiness;
  };

  const step = stream.step.bind(stream);
  /** A kept or removed tmp pack, or auto-maintenance left on, is a prepare step, not a silent fact. */
  const noteGitMaintenance = (output: string) => {
    for (const note of gitMaintenanceNotes(output)) step('branch', `Git maintenance: ${note}`);
  };
  const timeGit = createPrepareGitTimer((record) =>
    stream.step(record.name, record.detail, record),
  );

  let hookSupportDir: string | undefined;
  let hookSupportChecked = false;

  // The bundle sync lives in node-support/ensure.ts so every runner launch path
  // can run it, not only prepare; here it also feeds remapHookSupport below.
  const materializeHookSupport = async () => {
    if (!projectVars || hookSupportChecked) return;
    hookSupportChecked = true;
    const state = await ensureNodeSupportBundle(vars, runtimeDir, {
      step,
      projectVars,
      verify: 'full',
    });
    hookSupportDir = state?.supportDir;
  };

  const remapHookSupport = (command: string): string => {
    if (!hookSupportDir || !command) return command;
    const mapped = command
      .replaceAll('{{node_support_dir}}', literalReplacement(hookSupportDir))
      .replaceAll('{{NODE_SUPPORT_DIR}}', literalReplacement(hookSupportDir))
      .replaceAll(`${farmslotRoot()}/projects/`, literalReplacement(`${hookSupportDir}/projects/`))
      .replaceAll(`${farmslotRoot()}/scripts/`, literalReplacement(`${hookSupportDir}/scripts/`));
    return farmCommandRootsForSlot(vars).reduce(
      (cmd, root) =>
        cmd
          .replaceAll(`${root}/projects/`, literalReplacement(`${hookSupportDir}/projects/`))
          .replaceAll(`${root}/scripts/`, literalReplacement(`${hookSupportDir}/scripts/`)),
      mapped,
    );
  };

  const execGit = (operation: string, ...args: Parameters<typeof execOnSlot>) =>
    timeGit(operation, () => execOnSlot(...args));

  // Selected prepare profile (ADR-037). Assigned right after the connection
  // check; undefined only for steps that run before selection, none of which are
  // phase-gated or hook-expanding.
  let prepareProfile: ResolvedPrepareProfile | undefined;
  const profileName = (): string => prepareProfile?.name ?? 'full';
  const phaseEnabled = (phase: PreparePhase): boolean =>
    !prepareProfile || prepareProfile.phases.has(phase);
  // The deps, preflight, health and unlock hooks see the selected profile and the flow type, so a
  // single project script can branch on FARMSLOT_PREPARE_PROFILE / FARMSLOT_FLOW_TYPE instead of
  // per-profile hooks. Prerequisites, signing and the profile requirement probes don't.
  // Subshell form keeps the wrapper safe inside `a && b` chains.
  const withProfileEnv = (cmd: string): string =>
    `( ${prepareHookEnvExports(profileName(), params.flowType).join('; ')}; ${cmd} )`;

  const expandPrepareHook = (hookName: string): string => {
    const cmd = expandPrepareProfileHook(hookName, prepareProfile, projectJson, vars, projectVars);
    return remapHookSupport(cmd);
  };

  const installEvalRecipeHarness = async (): Promise<boolean> => {
    if (!params.runId) return false;
    const run = getRun(params.runId);
    if (!run?.engineState?.evalExperiment) return false;
    step('recipe-harness-install', 'Installing eval recipe harness');
    const result = await executeEvalHarnessLifecycle(run, 'install');
    if (!result.skipped) {
      step('recipe-harness-install', `Eval recipe harness installed (log: ${result.logPath})`);
    }
    return true;
  };

  // `known` lets a phase check reuse the previous snapshot's submodule discovery.
  const snapshotTrackedFiles = async (
    known?: TrackedFilesSnapshot,
  ): Promise<TrackedFilesSnapshot | null> => {
    checkAborted();
    const r = await execOnSlot(vars, buildTrackedFilesSnapshotCommand(vars.remoteRepo, known), {
      signal,
    });
    checkAborted();
    if (r.exitCode !== 0)
      throw new Error(
        `tracked-file snapshot failed on ${vars.slotId} (${vars.remoteRepo}): exit ${r.exitCode} ${(r.stderr || r.stdout).slice(-300)}`,
      );
    return parseTrackedFilesSnapshot(r.stdout);
  };

  const trackedPaths = async (command: string): Promise<string[]> => {
    const r = await execOnSlot(vars, command, { signal });
    checkAborted();
    if (r.exitCode !== 0)
      throw new Error(
        `tracked-file diff failed on ${vars.slotId} (${vars.remoteRepo}): ${r.stderr.slice(-200) || `exit ${r.exitCode}`}`,
      );
    return parseNulPaths(r.stdout);
  };

  // Fails the phase that changed a tracked file; returns the state the next phase is checked against.
  const checkTrackedFiles = async (
    baseline: TrackedFilesSnapshot | null,
    phase: string,
    command: string,
    allowed?: (file: string) => Promise<boolean>,
  ): Promise<TrackedFilesSnapshot | null> => {
    if (!baseline) return null;
    const after = await snapshotTrackedFiles(baseline);
    const fail = (message: string): never => {
      step('tracked-files', message);
      throw new Error(message);
    };
    if (!after)
      return fail(
        `prepare ${phase} left ${vars.remoteRepo} without its git work tree on ${vars.slotId} — command: ${command}`,
      );
    // HEAD and branch always compare; trees only once both sides have a merged index.
    const moved =
      baseline.head !== after.head || baseline.branch !== after.branch
        ? trackedFilesChangedMessage(phase, command, vars.slotId, baseline, after, [])
        : null;
    if (moved) fail(moved);
    if (after.unmerged) {
      if (!baseline.unmerged)
        fail(
          `prepare ${phase} left unmerged index entries on ${vars.slotId} — command: ${command}`,
        );
      return after;
    }
    // Conflicts resolved during this phase: full checks resume from here.
    if (baseline.unmerged) return after;
    if (snapshotsEqual(baseline, after)) return after;
    const files = [
      ...new Set([
        ...changedTrackedFiles(
          await trackedPaths(buildChangedPathsCommand(vars.remoteRepo, baseline, after)),
          await trackedPaths(buildDirtyPathsCommand(vars.remoteRepo, after)),
        ),
        ...changedSubmodules(baseline, after),
      ]),
    ].sort();
    const kept = allowed
      ? (await Promise.all(files.map(async (file) => ((await allowed(file)) ? [file] : [])))).flat()
      : [];
    if (kept.length) {
      lockfilesRewritten = kept;
      step(
        'tracked-files',
        `LOCKFILE DRIFT: prepare ${phase} rewrote ${kept.join(', ')} on this PR branch; the worker must commit it`,
      );
    }
    const message = trackedFilesChangedMessage(
      phase,
      command,
      vars.slotId,
      baseline,
      after,
      files.filter((file) => !kept.includes(file)),
    );
    if (message) fail(message);
    return after;
  };

  if (selectedApp) {
    await updateSlotStatus(params.slotId, { app: selectedApp });
    step('app', `Selected app ${selectedApp}`);
  }

  // 1. Connection check — local slots skip SSH entirely
  await ensureSlotReachable(vars, step);
  await materializeHookSupport();

  // Prove signing in the slot's tmux context before touching refs or installing
  // dependencies. A healthy node shell does not prove its tmux agent can sign.
  const identity = loadGitIdentity(undefined, vars.projectName);
  step(
    'git-identity',
    identity
      ? await syncGitIdentity(vars, identity)
      : `No farm git identity at ${gitIdentityConfigPath()}; nothing copied`,
  );
  const signing = await checkCommitSigning(vars, identity, {
    execute: async (command, timeout) => {
      let output = '';
      const result = await runPrepareCommand(vars, phaseLog('signing'), applyCommandEnv(command), {
        timeout,
        signal,
        windowLabel,
        phase: 'signing',
        preserveOtherPrepareWindows: true,
        onOutput: (_stream, data) => {
          output += data;
        },
      });
      return { ...result, stdout: output || result.stdout };
    },
  });
  step(signing.name, signing.detail);
  if (signing.status === 'fail') throw new Error(`Commit signing is not ready: ${signing.detail}`);

  // A pinned comparison run prepares only with a profile its project lists for this
  // platform, and its preflight, not the selection probe, proves the build.
  const pinned =
    opts?.pinned && projectPinsPrepare(projectJson)
      ? resolvePinnedProfile(projectJson, vars.platform, params.prepareProfile)
      : undefined;
  if (pinned) {
    if (!opts?.startRef) throw new Error('A pinned comparison run prepares only from a start ref');
    step(
      'profile',
      `Pinned comparison run: profile '${pinned.name}' installs a ${pinned.kind} build of start ${opts.startRef.requestedRef}`,
    );
  }

  // 1b. Resolve prepare profile (ADR-037): explicit request → prepare.default →
  // implicit full. Precondition failures walk the project's declared fallback
  // chain; every check and transition is logged as a prepare sub-step.
  const profileSelection = await selectPrepareProfile(
    // Both refs are resolved above before the git phase; requirement checks that
    // probe a target artifact (artifact_available) need them, not the slot's
    // current HEAD. prepareRef is the run's work branch (empty when none);
    // prepareDefaultRef lets a probe fall back to the default branch's artifact.
    {
      vars: effectiveVars,
      projectJson,
      projectVars,
      runtimeDir,
      prepareRef: branch,
      prepareDefaultRef: defaultBranch,
      prepareBaseSha: opts?.blindBaseSha,
      // required_skills_present selects the same rules task init will freeze,
      // which needs the flow and domain this prepare serves.
      ...(params.flowType ? { flow: params.flowType } : {}),
      ...(effectiveDomain ? { domain: effectiveDomain } : {}),
    },
    pinned?.name ?? params.prepareProfile,
    (candidate, result) =>
      step(
        'profile',
        `[${candidate}] ${result.requirement} ${result.ok ? 'ok' : 'fail'} — ${result.detail}`,
      ),
    checkPrepareRequirement,
    pinned
      ? { strict: true, skip: ['artifact_available'] }
      : { strict: params.strictProfile === true },
  );
  for (const fb of profileSelection.fallbacks) {
    step(
      'profile',
      `Profile '${fb.from}' preconditions failed (${fb.reason}); falling back to '${fb.to}'`,
    );
  }
  prepareProfile = profileSelection.profile;
  if (!phaseEnabled('git') && (branch || mergeMain || opts?.startRef)) {
    // Branch targeting, start refs and mergeMain are run-level (flow-driven)
    // parameters; a profile that omits git must not silently prepare the wrong ref.
    prepareProfile.phases.add('git');
    step(
      'profile',
      `git phase forced on: run supplies ${branch ? `branch ${branch}` : opts?.startRef ? `start ref ${opts.startRef.requestedRef}` : 'mergeMain'}`,
    );
  }
  step(
    'profile',
    `Prepare profile '${prepareProfile.name}' — phases: ${[...prepareProfile.phases].join(', ')}`,
  );

  // 1c. Device inventory errors must retain their cause, not look like missing devices.
  const device = vars.resourceVars.simulator || vars.resourceVars.avd;
  if (device && (vars.platform === 'ios' || vars.platform === 'android')) {
    step('device', `Checking device ${device}...`);
    const detail = await checkPrepareDevice(vars);
    if (detail) step('device', detail);
  }

  let fixturesSynced = false;
  // Fixtures are framework file materialization (template render + copy), not a
  // project hook invocation, so they intentionally do not receive
  // FARMSLOT_PREPARE_PROFILE or FARMSLOT_FLOW_TYPE (the flow reaches fixture sync as an
  // argument) — ADR-037's "every hook" covers deps/preflight/health/unlock, which run
  // project-owned commands.
  const syncFixtures = async () => {
    if (fixturesSynced) return;
    if (!phaseEnabled('fixtures')) {
      step('fixtures', `Fixtures sync skipped (profile ${profileName()})`);
      fixturesSynced = true;
      return;
    }
    checkAborted();
    step('fixtures', 'Syncing fixtures...');
    const syncLogPath = phaseLog('fixtures');
    const sync = () =>
      runFixtureSync(vars, {
        slotId: params.slotId,
        flowType: params.flowType,
        domain: effectiveDomain,
        selectedApp,
        logPath: syncLogPath,
        signal,
        prepareProfile: profileName(),
        nodeSupportDir: hookSupportDir,
        ...(skillsEnv ? { env: skillsEnv } : {}),
      });
    if (projectVars) {
      await syncPrepareFixtures(vars, {
        runtimeDir,
        supportDir: hookSupportDir ?? farmslotRoot(),
        sync,
        writeContext: (command) =>
          runPrepareCommand(vars, phaseLog('runtime-context'), command, {
            timeout: 30_000,
            signal,
            windowLabel,
            phase: 'fixtures',
            preserveOtherPrepareWindows: true,
          }),
      });
    } else await sync();
    step('fixtures', `Fixtures synced (log: ${syncLogPath})`);
    fixturesSynced = true;
  };

  await excludeSlotScaffolding(vars, projectJson);

  // 1d. A new run starts on a temp/ holding nothing of another run's: a held-out trial must not
  // read an earlier task, its scratch or its traces. Farm state and the task dirs of this run,
  // its parent chain and runs still bound to the slot stay. A nested Git checkout is deleted
  // and named. A warm handoff, a replay or a resumed task keeps its files. Anything that cannot
  // be deleted fails prepare, by name.
  // The clear-out's receipt goes to the run's prepare step first, which outlives this stream, so
  // a refusal below still leaves it. Its lines (up to 50 removed and 50 kept, then counts; this
  // cap also covers the checkout and task-dir lines) go out as one output chunk under one step.
  const scrubbingRun = params.runId ? getRun(params.runId) : undefined;
  let tempScrub: TempScrubReceipt | undefined;
  if (shouldScrubTempForRun(scrubbingRun)) {
    checkAborted();
    const scrub = await scrubTempForRun(vars, projectJson, scrubbingRun);
    if (scrub) {
      tempScrub = tempScrubReceipt(scrub);
      opts?.onTempScrubbed?.(tempScrub);
      const lines = tempScrubLines(tempScrub);
      if (lines.length) stream.output('stdout', lines.map((line) => `[clean] ${line}\n`).join(''));
      const summary = tempScrubSummary(tempScrub);
      if (summary) step('clean', summary);
      if (scrub.refused.length)
        throw new Error(
          `temp/ still holds another run's files: ${scrub.refused
            .map((entry) => `${entry.path} (${entry.reason})`)
            .join('; ')}`,
        );
    }
  }

  // 2. Verify clean state / checkout branch
  let current = (
    await execGit(
      'read-current-branch',
      vars,
      withFarmGitConfig(
        `git -C ${shellQuote(vars.remoteRepo)} rev-parse --abbrev-ref HEAD 2>/dev/null`,
      ),
    )
  ).stdout.trim();

  // A QA run, or this run's earlier attempt, leaves the slot detached at its
  // frozen head. Once the remote contains that commit nothing is lost by moving
  // off it. A start-ref prepare keeps HEAD, and any changes on it, until its
  // reset to its own head, after every refusal below; other prepares go back
  // to the idle branch first.
  if (!phaseEnabled('git')) {
    // Profiles without the git phase reuse the slot's current checkout. Branch,
    // start-ref and mergeMain runs never reach here — selection forces git on for them.
    step(
      'branch',
      `git sync skipped (profile ${profileName()}; HEAD stays on '${current || 'unknown'}')`,
    );
  } else {
    if (!branch && !opts?.startRef) {
      const idle = await resetSlotRepoToIdle(vars, projectJson, projectVars, defaultBranch);
      current = idle.linkedWorktree ? idle.trackingBranch : defaultBranch;
      step('branch', `Returned to idle ${current}`);
    }

    // 2b. Force local view of origin/HEAD to defaultBranch.
    // `gh pr create` defaults to refs/remotes/origin/HEAD when --base is omitted, so a drifted
    // symbolic ref silently produces wrong-base PRs. Reset it every prepare and hard-fail if
    // it still doesn't match — this is the single gate per CLAUDE.md.
    if (!opts?.blindBaseSha) {
      step('origin-head', `Resetting origin/HEAD to ${defaultBranch}...`);
      await execGit(
        'set-origin-head',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && git remote set-head origin ${shellQuote(defaultBranch)} 2>/dev/null`,
        ),
      );
      const originHead = (
        await execGit(
          'read-origin-head',
          vars,
          withFarmGitConfig(
            `cd ${shellQuote(vars.remoteRepo)} && git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null`,
          ),
        )
      ).stdout.trim();
      const expectedHead = `refs/remotes/origin/${defaultBranch}`;
      if (originHead !== expectedHead) {
        throw new Error(
          `origin/HEAD is '${originHead || 'unset'}' (expected '${expectedHead}'). Refusing to dispatch — gh pr create would default to the wrong base.`,
        );
      }
      step('origin-head', `origin/HEAD = ${expectedHead}`);
    }
  }

  const gitOperationKey = params.runId ?? params.requestId ?? randomUUID();
  // One capture for the prepare's guarded commands: the first parks the threatened work, covering
  // the trees the prepare can move to; later ones only check nothing else wrote in between.
  const guardedGit = slotGitMutations(
    vars,
    projectJson,
    () => ({
      defaultBranch,
      runId: params.runId,
      operationKey: gitOperationKey,
      blindBaseSha: opts?.blindBaseSha,
      blindRepoKey: opts?.blindRepoKey,
      targetBranches: [defaultBranch, ...(branch ? [branch] : [])],
      verifyWork: async () => {
        checkAborted();
      },
    }),
    () => [
      ...new Set(
        [
          opts?.blindBaseSha ?? `origin/${defaultBranch}`,
          resolvedStartRef?.resolvedSha,
          resolvedStackBase?.resolvedSha,
        ].filter((tree): tree is string => Boolean(tree)),
      ),
    ],
    execOnSlot,
  );
  const mutateGit = (operation: string, command: string, targetTrees: string[] = []) =>
    timeGit(operation, () => guardedGit(command, targetTrees), 'guarded-mutation');

  // A requested start ref must resolve to structured provenance on every branch
  // path: a slot already on the work branch, a preserved replay branch, or a
  // fresh branch. The dispatch refuses a run without it.
  // Resolved once: a branch name that moves between two calls would otherwise leave
  // the work branch on one commit and preflight's base on another.
  const resolveRequestedStartRef = async () => {
    if (!opts?.startRef || resolvedStartRef) return;
    step('start-ref', `Resolving base ref ${opts.startRef.requestedRef}...`);
    if (opts.blindBaseSha) {
      if (!opts.preserveBranch || opts.startRef.requestedRef !== opts.blindBaseSha)
        throw new Error('Blind prepare must preserve its verified base branch.');
      resolvedStartRef = {
        requestedRef: opts.blindBaseSha,
        resolvedSha: opts.blindBaseSha,
        resolvedAt: new Date().toISOString(),
      };
    } else
      resolvedStartRef = await resolveStartRefInRepo({
        repo: vars.remoteRepo,
        requestedRef: opts.startRef.requestedRef,
        exec: (command) => execGit('resolve-start-ref', vars, withFarmGitConfig(command)),
      });
    step(
      'start-ref',
      `Base ref ${resolvedStartRef.requestedRef} resolved to ${resolvedStartRef.resolvedSha}`,
    );
  };
  // A stacked run's base is another run's PR head, fetched from origin because
  // that is the only place a different slot or node can see it. Unlike a start
  // ref it only seeds a new branch: the work branch is published as usual.
  const resolveStackBase = async () => {
    if (!opts?.stackBase) return;
    step('stack-base', `Resolving stack base ${opts.stackBase.requestedRef}...`);
    resolvedStackBase = await resolveStartRefInRepo({
      repo: vars.remoteRepo,
      requestedRef: opts.stackBase.requestedRef,
      exec: (command) => execGit('resolve-stack-base', vars, withFarmGitConfig(command)),
    });
    step(
      'stack-base',
      `Stack base ${resolvedStackBase.requestedRef} resolved to ${resolvedStackBase.resolvedSha}`,
    );
    await opts.onStackBaseResolved?.(resolvedStackBase);
  };
  // The new-branch paths below do not check git's exit codes (a reused linked
  // worktree cannot delete or recreate its own checked-out branch). A stacked
  // branch must provably start at its base, so verify it and force it there.
  const ensureBranchAtStackBase = async () => {
    if (!resolvedStackBase || !branchCreatedFromBase || resolvedStartRef) return;
    const sha = resolvedStackBase.resolvedSha;
    const atBase = async () => {
      const r = await execGit(
        'read-worktree-head',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && git symbolic-ref --short HEAD && git rev-parse HEAD`,
        ),
      );
      return r.exitCode === 0 && r.stdout.trim() === `${branch}\n${sha}`;
    };
    if (await atBase()) return;
    await mutateGit(
      'reset-stack-base',
      `cd ${shellQuote(vars.remoteRepo)} && git checkout -B ${shellQuote(branch)} ${shellQuote(sha)}`,
      [sha],
    );
    if (!(await atBase())) {
      throw new Error(
        `Stacked branch ${branch} is not at its base ${sha} on ${vars.slotId} (${vars.remoteRepo})`,
      );
    }
    step('branch', `Reset ${branch} to stack base ${sha}`);
  };
  // A run's work branch with no commits beyond the project base carries no work,
  // only an old base: a replay of a run whose base has since gained a fix (for
  // example a sorted manifest the tracked-file check needs) must not keep
  // preparing the old tree. Once the branch is checked out (by the usual path),
  // move it forward to the current base. Branches with their own commits,
  // published branches, and runs with an explicit start ref or stack base are
  // never moved. The move is `git reset --keep` (no merge configuration applies)
  // after checking HEAD is still the probed branch and tip, is an ancestor of
  // the base, nothing is staged (reset --keep resets the index), and no local
  // file sits at a path the base adds or where it needs a directory (reset --keep
  // would overwrite an ignored one); pipefail makes a failed scan refuse. reset --keep refuses local edits
  // to changed files; any refusal keeps the branch where it was.
  const advanceEmptyWorkBranch = async () => {
    if (!branch || opts?.startRef || opts?.stackBase) return;
    const base = `origin/${defaultBranch}`;
    // Every caller has just put the slot on the work branch. Anything else means the
    // checkout changed under prepare, which cannot vouch for the tree it would continue on.
    // HEAD, its tip and the ancestry come from one command, so they describe one moment.
    const probe = await execGit(
      'probe-empty-work-branch',
      vars,
      withFarmGitConfig(
        `cd ${shellQuote(vars.remoteRepo)} && printf '%s\\n' "$(git symbolic-ref -q HEAD)" && git rev-list --count ${shellQuote(`${base}..HEAD`)} && git rev-parse HEAD ${shellQuote(`${base}^{commit}`)}`,
      ),
    );
    const [headRef = '', own, tip = '', baseSha = ''] = probe.stdout.split('\n');
    if (headRef !== `refs/heads/${branch}`)
      throw new Error(
        `${vars.slotId} is not on ${branch} after checkout (HEAD ${headRef || 'detached'}); refusing to continue on an unverified checkout`,
      );
    if (probe.exitCode !== 0) return;
    if (own !== '0' || !tip || !baseSha || tip === baseSha) return;
    // The flag sweep ends with `exit`, so it runs as its own command before the merge.
    const sweep = await mutateGit(
      'clear-advance-index-flags',
      `cd ${shellQuote(vars.remoteRepo)} && { ${CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND}; }`,
    );
    const moved =
      sweep.exitCode !== 0
        ? sweep
        : await mutateGit(
            'advance-empty-work-branch',
            // Re-checked inside the guarded command: the guard can rerun it after recapturing a
            // checkout that changed since the probe.
            `set -o pipefail; cd ${shellQuote(vars.remoteRepo)} && { [ "$(git symbolic-ref -q HEAD)" = ${shellQuote(`refs/heads/${branch}`)} ] && [ "$(git rev-parse HEAD)" = ${shellQuote(tip)} ] || { echo 'the checkout changed since the probe' >&2; exit 3; }; } && git merge-base --is-ancestor HEAD ${shellQuote(baseSha)} && { git diff --cached --quiet --ignore-submodules=none HEAD -- || { echo 'staged changes would be reset' >&2; exit 1; }; } && { git diff --no-renames --diff-filter=A --name-only -z HEAD ${shellQuote(baseSha)} | while IFS= read -r -d '' p; do covered=; rest="$p"; pre=; while [ "$rest" != "\${rest#*/}" ]; do pre="\${pre:+$pre/}\${rest%%/*}"; rest="\${rest#*/}"; if [ -L "$pre" ] || { [ -e "$pre" ] && [ ! -d "$pre" ]; }; then if git cat-file -e "HEAD:$pre" 2>/dev/null; then covered=1; break; fi; echo "$pre is a local file where the new base needs a directory" >&2; exit 1; fi; done; [ -n "$covered" ] && continue; if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then echo "$p exists locally and the new base tracks it" >&2; exit 1; elif [ -d "$p" ]; then others=$(git ls-files --others -- "$p") || exit 1; if [ -n "$others" ]; then echo "$p holds local files and the new base tracks it as a file" >&2; exit 1; fi; fi; done; } && git reset --keep ${shellQuote(baseSha)} && [ "$(git rev-parse HEAD)" = ${shellQuote(baseSha)} ]`,
            [baseSha],
          );
    // Exit 3: the checkout is no longer the probed branch and tip. Prepare cannot vouch
    // for the tree it would continue on, so it stops instead of reporting success.
    if (moved.exitCode === 3)
      throw new Error(
        `${branch} on ${vars.slotId} changed while prepare was moving it to ${base}; refusing to continue on an unverified checkout`,
      );
    if (moved.exitCode !== 0) {
      step(
        'branch',
        `${branch} has no commits beyond ${base} but stays at ${tip.slice(0, 12)}: ${(moved.stderr || moved.stdout).trim().slice(-200)}`,
      );
      return;
    }
    step(
      'branch',
      `${branch} had no commits beyond ${base}; fast-forwarded from ${tip.slice(0, 12)} to ${baseSha.slice(0, 12)}`,
    );
  };
  // A start ref means two different things. For dev/fix-bug it is an
  // artifact-only replay base: the work branch must be local-only, and the
  // policy below refuses a remote-published branch on every non-replay path (a
  // prepare replay continues the branch it already gated). For qa it is
  // the frozen validation head the gateway derived from the PR: the slot lands
  // on that exact commit, on the PR branch, and nothing is pushed.
  const startRefPolicyApplies = params.flowType === 'dev' || params.flowType === 'fix-bug';
  // Release keeps a work branch that holds unpushed commits, so a new run of the ticket finds
  // it (dropParkedBranch). Before prepare deletes or resets a branch, those commits get a
  // branch of their own: the guard's parked ref alone is pruned after the retention window.
  // `name` defaults to the run's branch; `null` means whatever branch the checkout is on.
  // `target` is where the branch moves; commits it still reaches are not stranded. One command:
  // probe, keep and report, so a re-prepare pays one round trip per site.
  const keptBranches: string[] = [];
  const keepUnpushedBranch = async ({
    name = branch,
    target,
  }: { name?: string | null; target?: string } = {}) => {
    if (name === undefined) return;
    const which = name === null ? '$(git symbolic-ref -q --short HEAD)' : shellQuote(name);
    const keep = await execGit(
      'keep-unpushed-branch',
      vars,
      withFarmGitConfig(
        [
          `cd ${shellQuote(vars.remoteRepo)} || exit 2`,
          `b=${which}; [ -n "$b" ] || exit 0`,
          // show-ref exits 1 for a missing ref; anything else is a failed check.
          'git show-ref --verify --quiet "refs/heads/$b"; found=$?; [ "$found" -eq 1 ] && exit 0; [ "$found" -eq 0 ] || exit 2',
          'head=$(git rev-parse --verify "refs/heads/$b") || exit 2',
          `stranded=$(git rev-list --max-count=1 "$head" --not --remotes ${target ? shellQuote(target) : ''}) || exit 2`,
          '[ -n "$stranded" ] || exit 0',
          // A kept branch that is itself about to move gets a second suffix: naming the copy
          // after the moving branch would leave its commits nowhere.
          `kept="$b-kept-$(printf '%.12s' "$head")"`,
          '[ "$(git rev-parse --verify --quiet "refs/heads/$kept")" = "$head" ] || git branch "$kept" "$head" || exit 3',
          `printf '%s\\n' "$b" "$kept"`,
        ].join('\n'),
      ),
    );
    if (keep.exitCode !== 0)
      throw new Error(
        `${keep.exitCode === 3 ? 'Cannot keep' : 'Cannot check'} the unpushed commits of ${name ?? 'the current branch'} on ${vars.slotId}; the branch was not changed: ${(keep.stderr || keep.stdout).trim().slice(-200)}`,
      );
    const [source, kept] = keep.stdout.trim().split('\n');
    if (!source || !kept) return;
    keptBranches.push(kept);
    opts?.onBranchKept?.(kept);
    step('branch', `Kept unpushed commits of ${source} on ${kept}`);
  };
  // Whatever path put the slot on the branch, the provenance must describe the
  // tree the run executes on: with a start ref the branch is reset to the
  // resolved commit, never left at whatever origin or the local branch holds.
  const resetBranchToStartRef = async () => {
    if (!resolvedStartRef) return;
    await keepUnpushedBranch({ target: resolvedStartRef.resolvedSha });
    // The same index refresh every other reset --hard in this file runs first,
    // so a stale index.lock cannot fail it (the flag sweep runs as its own
    // command on the paths that need it: it ends with exit).
    const resetR = await mutateGit(
      'reset-start-ref',
      `cd ${shellQuote(vars.remoteRepo)} && { ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard ${shellQuote(resolvedStartRef.resolvedSha)} && git clean -fd; }`,
      [resolvedStartRef.resolvedSha],
    );
    if (resetR.exitCode !== 0) {
      throw new Error(
        `reset to start ref ${resolvedStartRef.resolvedSha} failed on ${vars.slotId} (${vars.remoteRepo}): ${resetR.stderr.slice(-200) || resetR.stdout.slice(-200)}`,
      );
    }
    const dirty = (
      await execGit(
        'verify-start-ref-clean',
        vars,
        withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && git status --porcelain`),
      )
    ).stdout.trim();
    if (dirty) {
      throw new Error(
        `Working tree still dirty on ${vars.slotId} after reset to start ref ${resolvedStartRef.resolvedSha}. Refusing to prepare stale/dirty slot. Inspect with: cd ${shellQuote(vars.remoteRepo)} && git status\nDirty paths:\n${dirty}`,
      );
    }
    step(
      'branch',
      `${branch || 'HEAD'} reset to requested start ref ${resolvedStartRef.resolvedSha}`,
    );
  };
  if (branch) await opts?.beforeBranchSetup?.();
  if (branch && opts?.preserveBranch) {
    if (current !== branch) await waitForSlotGitIndex(vars, execOnSlot);
    let localExists =
      (
        await execGit(
          'probe-replay-branch',
          vars,
          withFarmGitConfig(
            `cd ${shellQuote(vars.remoteRepo)} && git show-ref --verify --quiet ${shellQuote(`refs/heads/${branch}`)}`,
          ),
        )
      ).exitCode === 0;
    // A finished artifact-only run's release parked its branch commits and dropped the branch;
    // its replay gets the branch back from the parked head.
    const parked =
      !localExists && params.runId
        ? await restoreParkedBranch(getRun(params.runId), vars, branch, execOnSlot, {
            project: projectJson,
            defaultBranch,
          })
        : null;
    if (parked) {
      localExists = true;
      step('branch', `Restored ${branch} from its parked head ${parked.ref}`);
    }
    if (!localExists && !opts.allowMissingReplayBranch) {
      throw new Error(
        `Replay cannot preserve ${branch}: the local branch no longer exists on ${params.slotId}. ` +
          `Restore the branch before replaying prepare, or replay from find-slot with a published branch.`,
      );
    }
    if (!localExists) {
      // This retry has durable proof branch setup never started. Create without
      // reset/clean or deleting refs; conflicting local work must stop checkout.
      const fetch = await execGit(
        'fetch-replay-default',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
        ),
      );
      noteGitMaintenance(fetch.stdout);
      if (fetch.exitCode !== 0)
        throw new Error(`Replay base fetch failed: ${fetch.stderr || fetch.stdout}`);
      await resolveRequestedStartRef();
      await resolveStackBase();
      const base =
        resolvedStartRef?.resolvedSha ??
        resolvedStackBase?.resolvedSha ??
        `origin/${defaultBranch}`;
      const create = await execGit(
        'create-replay-branch',
        vars,
        withFarmGitConfig(
          `git -C ${shellQuote(vars.remoteRepo)} checkout -b ${shellQuote(branch)} ${shellQuote(base)}`,
        ),
      );
      if (create.exitCode !== 0)
        throw new Error(`Replay branch creation failed: ${create.stderr || create.stdout}`);
      step('branch', `Created ${branch} after prepare failed before branch setup`);
    } else if (current !== branch) {
      const checkoutR = await mutateGit(
        'checkout-replay-branch',
        `cd ${shellQuote(vars.remoteRepo)} && git checkout ${shellQuote(branch)}`,
      );
      if (checkoutR.exitCode !== 0) {
        throw new Error(
          `Replay could not restore ${branch} on ${params.slotId}: ${checkoutR.stderr.slice(-200) || checkoutR.stdout.slice(-200)}`,
        );
      }
    }
    if (localExists) {
      step('branch', `Replay preserving existing local ${branch} without reset or clean`);
      // Only a local-only branch may move; a failed probe or fetch keeps it as it is.
      if (!opts.startRef && !opts.stackBase) {
        const remote = await execGit(
          'probe-replay-remote-branch',
          vars,
          withFarmGitConfig(
            `git -C ${shellQuote(vars.remoteRepo)} ls-remote --exit-code --heads origin ${shellQuote(`refs/heads/${branch}`)}`,
          ),
        );
        replayBranchOnOrigin = remote.exitCode === 0;
        const fetchBase =
          remote.exitCode === 2
            ? await execGit(
                'fetch-replay-base',
                vars,
                withFarmGitConfig(
                  `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
                ),
              )
            : null;
        if (fetchBase) noteGitMaintenance(fetchBase.stdout);
        if (fetchBase?.exitCode === 0) await advanceEmptyWorkBranch();
        else if (remote.exitCode !== 0 && remote.exitCode !== 2)
          step('branch', `Replay kept ${branch} as is: could not tell whether origin has it`);
        else if (fetchBase)
          step('branch', `Replay kept ${branch} as is: fetching origin/${defaultBranch} failed`);
      }
    }
  }
  if (branch && opts?.preserveBranch) {
    // A replay keeps its branch: it is a PR branch when origin has it. Only a flow whose
    // permission depends on that (dev) needs to ask origin.
    if (
      replayBranchOnOrigin === undefined &&
      lockfileDriftAllowed(params.flowType, true) !== lockfileDriftAllowed(params.flowType, false)
    )
      replayBranchOnOrigin =
        (
          await execGit(
            'probe-replay-published',
            vars,
            withFarmGitConfig(
              `git -C ${shellQuote(vars.remoteRepo)} ls-remote --exit-code --heads origin ${shellQuote(`refs/heads/${branch}`)}`,
            ),
          )
        ).exitCode === 0;
    workBranchPublished = replayBranchOnOrigin === true;
    await resolveRequestedStartRef();
  } else if (branch) {
    step('branch', `Checking out ${branch}...`);
    if (current === branch && !forceNewBranch) {
      const fetchBranchR = await execGit(
        'fetch-current-branch',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(branch))}`,
        ),
      );
      noteGitMaintenance(fetchBranchR.stdout);
      if (fetchBranchR.exitCode === 0) {
        workBranchPublished = true;
        const refreshCurrentBranchR = await mutateGit(
          'clear-current-index-flags',
          `cd ${shellQuote(vars.remoteRepo)} && { ${CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND}; }`,
        );
        if (refreshCurrentBranchR.exitCode !== 0) {
          throw new Error(
            `failed to clear skip-worktree/assume-unchanged flags on ${vars.slotId} (${vars.remoteRepo}): ${refreshCurrentBranchR.stderr.slice(-200) || refreshCurrentBranchR.stdout.slice(-200)}`,
          );
        }
        await keepUnpushedBranch();
        const resetBranchR = await mutateGit(
          'reset-current-branch',
          `cd ${shellQuote(vars.remoteRepo)} && git reset --hard ${shellQuote(`origin/${branch}`)} && git clean -fd`,
          [`origin/${branch}`],
        );
        if (resetBranchR.exitCode !== 0) {
          throw new Error(
            `Branch refresh failed: ${resetBranchR.stderr.slice(-200) || resetBranchR.stdout.slice(-200)}`,
          );
        }
        const dirty = (
          await execGit(
            'verify-current-clean',
            vars,
            withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && git status --porcelain`),
          )
        ).stdout.trim();
        if (dirty) {
          throw new Error(
            `Working tree still dirty on ${vars.slotId} after reset to origin/${branch}. Refusing to prepare stale/dirty slot. Inspect with: cd ${shellQuote(vars.remoteRepo)} && git status\nDirty paths:\n${dirty}`,
          );
        }
        step('branch', `Already on ${branch}; reset to origin/${branch}`);
        await resolveRequestedStartRef();
        if (startRefPolicyApplies) {
          assertStartRefWorkBranchIsLocalOnly({
            branch,
            remoteExists: true,
            startRef: resolvedStartRef,
          });
        }
        await resetBranchToStartRef();
      } else {
        const fetchErr = `${fetchBranchR.stderr}\n${fetchBranchR.stdout}`;
        if (!/couldn't find remote ref|could not find remote ref|no such ref/i.test(fetchErr)) {
          throw new Error(
            `git fetch origin ${branch} failed on ${vars.slotId} (${vars.remoteRepo}): ${fetchBranchR.stderr.slice(-200) || fetchBranchR.stdout.slice(-200)}`,
          );
        }
        step('branch', `Remote branch ${branch} not found; using existing local ${branch}`);
        if (!opts?.startRef && !opts?.stackBase) {
          const fetchBase = await execGit(
            'fetch-current-base',
            vars,
            withFarmGitConfig(
              `cd ${shellQuote(vars.remoteRepo)} && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
            ),
          );
          if (fetchBase.exitCode === 0) await advanceEmptyWorkBranch();
          else step('branch', `Kept ${branch} as is: fetching origin/${defaultBranch} failed`);
        }
        await resolveRequestedStartRef();
        if (startRefPolicyApplies) {
          assertStartRefWorkBranchIsLocalOnly({
            branch,
            remoteExists: false,
            startRef: resolvedStartRef,
          });
        }
        if (resolvedStartRef) {
          const refreshLocalBranchR = await mutateGit(
            'clear-local-index-flags',
            `cd ${shellQuote(vars.remoteRepo)} && { ${CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND}; }`,
          );
          if (refreshLocalBranchR.exitCode !== 0) {
            throw new Error(
              `failed to clear skip-worktree/assume-unchanged flags on ${vars.slotId} (${vars.remoteRepo}): ${refreshLocalBranchR.stderr.slice(-200) || refreshLocalBranchR.stdout.slice(-200)}`,
            );
          }
        }
        await resetBranchToStartRef();
      }
    } else {
      const fetchDefaultR = await execGit(
        'fetch-default',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
        ),
      );
      noteGitMaintenance(fetchDefaultR.stdout);
      if (fetchDefaultR.exitCode !== 0)
        throw new Error(
          `git fetch origin ${defaultBranch} failed on ${vars.slotId} (${vars.remoteRepo}): ${fetchDefaultR.stderr.slice(-200) || fetchDefaultR.stdout.slice(-200)}`,
        );
      await resolveRequestedStartRef();
      await resolveStackBase();
      const fetchBranchR = await execGit(
        'fetch-work-branch',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && git fetch origin ${shellQuote(remoteBranchRefspec(branch))}`,
        ),
      );
      if (fetchBranchR.exitCode !== 0) {
        const fetchErr = `${fetchBranchR.stderr}\n${fetchBranchR.stdout}`;
        if (!/couldn't find remote ref|could not find remote ref|no such ref/i.test(fetchErr)) {
          throw new Error(
            `git fetch origin ${branch} failed on ${vars.slotId} (${vars.remoteRepo}): ${fetchBranchR.stderr.slice(-200) || fetchBranchR.stdout.slice(-200)}`,
          );
        }
        step('branch', `Remote branch ${branch} not found; will create locally if needed`);
      }
      // Linked worktrees reset their current branch below, before branch deletion.
      // Check the freshly fetched published tip before either mutation.
      if (forceNewBranch && fetchBranchR.exitCode === 0) {
        await assertPublishedPrepareBranchContained(vars, branch, [
          `origin/${defaultBranch}`,
          ...(resolvedStartRef ? [resolvedStartRef.resolvedSha] : []),
        ]);
      }
      // Clear any skip-worktree / assume-unchanged flags inherited from a prior
      // fixture run. Legacy sync-fixtures.sh used `--skip-worktree` to hide
      // fixture-written tracked files from `git status`; the flag persisted
      // across runs and permanently broke `git reset --hard <ref>` ("Entry not
      // uptodate. Cannot merge."). Sweep here so the cleanup chain below is
      // guaranteed effective regardless of slot history. `git ls-files -v`
      // prefixes flagged entries with a single letter — uppercase `S` for
      // skip-worktree, lowercase `h`/`s`/`m`/`r`/`c`/`k` for assume-unchanged
      // variants. We pre-collect paths in shell so the empty case (no flags)
      // skips the update loop entirely, and each path is read line-by-line so
      // tracked paths containing spaces are preserved.
      // Two passes are required: `git update-index --no-skip-worktree
      // --no-assume-unchanged` exits 0 but only applies the last flag (git's
      // argument parsing keeps the final mutation), so combining them silently
      // leaves skip-worktree intact and the next `reset --hard <ref>` trips on
      // "Entry not uptodate. Cannot merge." Run them as separate invocations.
      const flagSweep = await mutateGit(
        'clear-index-flags',
        `cd ${shellQuote(vars.remoteRepo)} && { ${CLEAR_INDEX_FLAGS_COMMAND}; }`,
      );
      if (flagSweep.exitCode !== 0)
        throw new Error(
          `failed to clear skip-worktree/assume-unchanged flags on ${vars.slotId} (${vars.remoteRepo}): ${flagSweep.stderr.slice(-200) || flagSweep.stdout.slice(-200)}`,
        );
      // Force a clean tree at origin/<defaultBranch> so subsequent checkouts can never
      // be blocked by tracked-file modifications left over from a prior worker or
      // fixture write. Each step runs separately with exitCode checks so a failure
      // (e.g. defaultBranch missing locally on a fresh clone) surfaces immediately
      // instead of being masked by `;` chaining and a wrong-base downstream checkout.
      // Note: `git clean -fd` deliberately preserves ignored files (node_modules etc.).
      // If a future fixture writes to a gitignored path that conflicts with a tracked
      // file in the target branch, this still fails — handled by the porcelain check.
      //
      // `git update-index --refresh -q` is run before every `reset --hard <ref>` to
      // flush stale stat-cache entries left by `flagSweep` above (which clears
      // skip-worktree / assume-unchanged) AND by `syncFixtures` overwriting tracked
      // files listed in `.git/info/exclude` (e.g. AGENTS.md). Without the refresh,
      // git refuses with "Entry 'AGENTS.md' not uptodate. Cannot merge." Exit
      // non-zero when files differ is expected and ignored (`|| true`); the reset
      // itself does the actual normalization once `flagSweep` actually clears
      // skip-worktree (see the two-pass note above).
      // Same prefix detects + clears a stale `.git/index.lock` left by a crashed
      // prior git invocation — without this, every retry within ~5min hits
      // "Could not reset index file" until the lock ages out.
      const resetR = await mutateGit(
        'reset-head',
        `cd ${shellQuote(vars.remoteRepo)} && { ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard HEAD; }`,
      );
      if (resetR.exitCode !== 0)
        throw new Error(
          `reset --hard HEAD failed on ${vars.slotId} (${vars.remoteRepo}): ${resetR.stderr.slice(-200) || resetR.stdout.slice(-200)}`,
        );
      // Under the same capture, so the next guarded command sees the checkout this left.
      const cleanR = await mutateGit(
        'clean-worktree',
        `cd ${shellQuote(vars.remoteRepo)} && git clean -fd`,
      );
      if (cleanR.exitCode !== 0)
        throw new Error(
          `git clean -fd failed on ${vars.slotId} (${vars.remoteRepo}): ${cleanR.stderr.slice(-200) || cleanR.stdout.slice(-200)}`,
        );
      const linkedWorktree = await detectLinkedWorktree(vars);
      const baseResetRef = worktreeBaseResetRef(defaultBranch, resolvedStartRef ?? null);
      if (linkedWorktree) {
        // Git worktrees cannot checkout `main` when it is active in the primary clone.
        // Reset the current worktree branch directly to the resolved base commit instead.
        await keepUnpushedBranch({ name: null, target: baseResetRef });
        const ffR = await mutateGit(
          'reset-linked-base',
          `cd ${shellQuote(vars.remoteRepo)} && { ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard ${shellQuote(baseResetRef)}; }`,
          [baseResetRef],
        );
        if (ffR.exitCode !== 0)
          throw new Error(
            `worktree reset to ${baseResetRef} failed on ${vars.slotId} (${vars.remoteRepo}): ${ffR.stderr.slice(-200) || ffR.stdout.slice(-200)}`,
          );
        const dirty = (
          await execGit(
            'verify-linked-clean',
            vars,
            withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && git status --porcelain`),
          )
        ).stdout.trim();
        if (dirty) {
          throw new Error(
            `Working tree still dirty on ${vars.slotId} after worktree reset to ${baseResetRef}. Refusing to checkout ${branch}. Inspect with: cd ${shellQuote(vars.remoteRepo)} && git status\nDirty paths:\n${dirty}`,
          );
        }
        step('branch', `Worktree synced to ${baseResetRef} without checking out ${defaultBranch}`);
      } else {
        const coDefaultR = await mutateGit(
          'checkout-default',
          `cd ${shellQuote(vars.remoteRepo)} && git checkout ${defaultBranch}`,
        );
        if (coDefaultR.exitCode !== 0)
          throw new Error(
            `checkout ${defaultBranch} failed on ${vars.slotId} (${vars.remoteRepo}): ${coDefaultR.stderr.slice(-200) || coDefaultR.stdout.slice(-200)}`,
          );
        const ffR = await mutateGit(
          'reset-default',
          `cd ${shellQuote(vars.remoteRepo)} && { ${REFRESH_INDEX_AND_UNLOCK_COMMAND}; git reset --hard origin/${defaultBranch}; }`,
          [`origin/${defaultBranch}`],
        );
        if (ffR.exitCode !== 0)
          throw new Error(
            `fast-forward to origin/${defaultBranch} failed on ${vars.slotId} (${vars.remoteRepo}): ${ffR.stderr.slice(-200) || ffR.stdout.slice(-200)}`,
          );
        const dirty = (
          await execGit(
            'verify-default-clean',
            vars,
            withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && git status --porcelain`),
          )
        ).stdout.trim();
        if (dirty) {
          throw new Error(
            `Working tree still dirty on ${vars.slotId} after reset to origin/${defaultBranch}. Refusing to checkout ${branch}. Inspect with: cd ${shellQuote(vars.remoteRepo)} && git status\nDirty paths:\n${dirty}`,
          );
        }
        step(
          'branch',
          `Local ${defaultBranch} fast-forwarded to origin/${defaultBranch} (clean tree)`,
        );
      }
      // The work-branch fetch above already answered whether origin has the branch: it
      // succeeded, or it failed only because the ref is absent (any other failure threw).
      const remoteExists = fetchBranchR.exitCode === 0;
      // A forced new branch replaces the published one with a fresh branch from the base.
      workBranchPublished = remoteExists && !forceNewBranch;
      const newBranchBase =
        resolvedStartRef?.resolvedSha ??
        resolvedStackBase?.resolvedSha ??
        `origin/${defaultBranch}`;
      const newBranchBaseLabel = resolvedStartRef
        ? resolvedStartRef.resolvedSha
        : resolvedStackBase
          ? `${resolvedStackBase.requestedRef} (${resolvedStackBase.resolvedSha})`
          : `origin/${defaultBranch}`;
      if (startRefPolicyApplies) {
        assertStartRefWorkBranchIsLocalOnly({ branch, remoteExists, startRef: resolvedStartRef });
      }

      if (forceNewBranch && remoteExists) {
        // New work flow (fix-bug/dev): delete stale remote branch and recreate from defaultBranch
        step('branch', `Deleting stale remote ${branch} (forceNewBranch)...`);
        if (!linkedWorktree) {
          await mutateGit(
            'checkout-default-before-delete',
            `cd ${shellQuote(vars.remoteRepo)} && git checkout ${defaultBranch} 2>/dev/null`,
          );
        }
        await keepUnpushedBranch({ target: newBranchBase });
        await mutateGit(
          'delete-local-branch',
          `cd ${shellQuote(vars.remoteRepo)} && git branch -D ${shellQuote(branch)} 2>/dev/null`,
        );
        await execGit(
          'delete-remote-branch',
          vars,
          withFarmGitConfig(
            `cd ${shellQuote(vars.remoteRepo)} && git push origin --delete ${shellQuote(branch)} 2>/dev/null`,
          ),
        );
        branchCreatedFromBase = true;
        await mutateGit(
          'recreate-branch',
          `cd ${shellQuote(vars.remoteRepo)} && git checkout -b ${shellQuote(branch)} ${shellQuote(newBranchBase)}`,
          [newBranchBase],
        );
        step('branch', `Recreated ${branch} from ${newBranchBaseLabel}`);
      } else if (remoteExists) {
        const localExists =
          (
            await execGit(
              'probe-tracking-branch',
              vars,
              withFarmGitConfig(
                `cd ${shellQuote(vars.remoteRepo)} && git rev-parse --verify ${shellQuote(branch)} >/dev/null 2>&1`,
              ),
            )
          ).exitCode === 0;
        if (localExists) {
          await keepUnpushedBranch();
          const coR = await mutateGit(
            'reset-tracking-branch',
            `cd ${shellQuote(vars.remoteRepo)} && git checkout ${shellQuote(branch)} && git reset --hard ${shellQuote(`origin/${branch}`)}`,
            [`origin/${branch}`],
          );
          if (coR.exitCode !== 0)
            throw new Error(
              `Branch checkout failed: ${coR.stderr.slice(-200) || coR.stdout.slice(-200)}`,
            );
          step('branch', `Switched to ${branch} (reset to origin/${branch})`);
          await resetBranchToStartRef();
        } else {
          const coR = await mutateGit(
            'create-tracking-branch',
            `cd ${shellQuote(vars.remoteRepo)} && git checkout -b ${shellQuote(branch)} ${shellQuote(`origin/${branch}`)}`,
            [`origin/${branch}`],
          );
          if (coR.exitCode !== 0)
            throw new Error(
              `Branch create failed: ${coR.stderr.slice(-200) || coR.stdout.slice(-200)}`,
            );
          step('branch', `Created ${branch} tracking origin/${branch}`);
          await resetBranchToStartRef();
        }
      } else {
        const localExists =
          (
            await execGit(
              'probe-local-branch',
              vars,
              withFarmGitConfig(
                `cd ${shellQuote(vars.remoteRepo)} && git rev-parse --verify ${shellQuote(branch)} >/dev/null 2>&1`,
              ),
            )
          ).exitCode === 0;
        if (localExists) {
          if (forceNewBranch) {
            branchCreatedFromBase = true;
            await keepUnpushedBranch({ target: newBranchBase });
            if (linkedWorktree) {
              await mutateGit(
                'delete-local-replay-branch',
                `cd ${shellQuote(vars.remoteRepo)} && git branch -D ${shellQuote(branch)} 2>/dev/null`,
              );
              await mutateGit(
                'recreate-local-branch',
                `cd ${shellQuote(vars.remoteRepo)} && git checkout -b ${shellQuote(branch)} ${shellQuote(newBranchBase)}`,
                [newBranchBase],
              );
            } else {
              // The slot is on the clean <default> (verified above): delete and recreate in one
              // pass, instead of a second checkout of <default>, `branch -D` and `checkout -b`.
              const recreateR = await mutateGit(
                'recreate-local-branch',
                `cd ${shellQuote(vars.remoteRepo)} && { ${recreateBranchCommand(branch, newBranchBase, shellQuote)}; }`,
                [newBranchBase],
              );
              if (recreateR.exitCode !== 0)
                throw new Error(
                  `recreating ${branch} at ${newBranchBaseLabel} failed on ${vars.slotId} (${vars.remoteRepo}): ${recreateR.stderr.slice(-200) || recreateR.stdout.slice(-200)}`,
                );
            }
            step('branch', `Recreated local ${branch} from ${newBranchBaseLabel}`);
          } else {
            await mutateGit(
              'checkout-local-branch',
              `cd ${shellQuote(vars.remoteRepo)} && git checkout ${shellQuote(branch)}`,
            );
            await advanceEmptyWorkBranch();
            step('branch', `Switched to existing local ${branch}`);
            await resetBranchToStartRef();
          }
        } else {
          branchCreatedFromBase = true;
          await mutateGit(
            'create-new-branch',
            `cd ${shellQuote(vars.remoteRepo)} && git checkout -b ${shellQuote(branch)} ${shellQuote(newBranchBase)}`,
            [newBranchBase],
          );
          step('branch', `Created ${branch} from ${newBranchBaseLabel}`);
        }
      }
    }
  } else if (opts?.startRef) {
    // The slot is on its idle branch or detached at a commit origin contains
    // (checked above). Detaching first keeps that branch where it was; release
    // checks it out again.
    await resolveRequestedStartRef();
    const flagSweep = await mutateGit(
      'clear-detached-index-flags',
      `cd ${shellQuote(vars.remoteRepo)} && { ${CLEAR_INDEX_FLAGS_THEN_REFRESH_COMMAND}; }`,
    );
    if (flagSweep.exitCode !== 0)
      throw new Error(
        `failed to clear skip-worktree/assume-unchanged flags on ${vars.slotId} (${vars.remoteRepo}): ${flagSweep.stderr.slice(-200) || flagSweep.stdout.slice(-200)}`,
      );
    const detachR = await mutateGit(
      'detach-head',
      `cd ${shellQuote(vars.remoteRepo)} && git checkout --detach`,
    );
    if (detachR.exitCode !== 0)
      throw new Error(
        `git checkout --detach failed on ${vars.slotId} (${vars.remoteRepo}): ${detachR.stderr.slice(-200) || detachR.stdout.slice(-200)}`,
      );
    await resetBranchToStartRef();
  }

  if (branch) await ensureBranchAtStackBase();

  // 2c. Merge main (opt-in only for review-pr; worker flows use explicit mergeMain)
  if (mergeMain && branch) {
    const mergeStrategy = resolvePrepareMergeMainStrategy(
      projectJson,
      params.flowType,
      params.mergeMainStrategy as 'merge' | 'rebase' | undefined,
    );
    const softFailIntegration = shouldSoftFailPrepareIntegration(params.flowType);
    const linkedWorktree = await detectLinkedWorktree(vars);
    const resetToOriginBranch = async (detail: string) => {
      await mutateGit(
        'reset-integration-branch',
        `cd ${shellQuote(vars.remoteRepo)} && git checkout ${shellQuote(branch)} 2>/dev/null && git reset --hard ${shellQuote(`origin/${branch}`)} 2>/dev/null`,
        [`origin/${branch}`],
      );
      step('merge', detail);
    };
    step('merge', `Fetching origin/${defaultBranch} before integrate-main...`);
    const fetchDefaultR = await execGit(
      'fetch-integration-default',
      vars,
      withFarmGitConfig(
        `cd ${shellQuote(vars.remoteRepo)} && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
      ),
    );
    if (fetchDefaultR.exitCode !== 0) {
      const fetchErr =
        fetchDefaultR.stderr.slice(-200) || fetchDefaultR.stdout.slice(-200) || 'unknown error';
      if (softFailIntegration) {
        await resetToOriginBranch(
          `Fetch origin/${defaultBranch} failed — reviewing branch at origin/${branch} instead (${fetchErr})`,
        );
      } else {
        throw new Error(
          `git fetch origin ${defaultBranch} failed on ${vars.slotId} (${vars.remoteRepo}): ${fetchErr}`,
        );
      }
    } else if (mergeStrategy === 'rebase') {
      step('merge', `Rebasing ${branch} onto origin/${defaultBranch}...`);
      const rebaseR = await execGit(
        'rebase',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && git rebase ${shellQuote(`origin/${defaultBranch}`)} 2>&1`,
        ),
      );
      const rebaseConflict =
        rebaseR.exitCode !== 0 ||
        /CONFLICT|could not apply|patch failed/i.test(rebaseR.stdout + rebaseR.stderr);
      if (rebaseConflict) {
        await execGit(
          'abort-rebase',
          vars,
          withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && git rebase --abort 2>/dev/null`),
        );
        if (softFailIntegration) {
          await resetToOriginBranch(
            `Rebase onto origin/${defaultBranch} conflicted — reviewing branch at origin/${branch} instead`,
          );
        } else {
          throw new Error(`Rebase conflict — PR author must rebase/merge ${defaultBranch}`);
        }
      } else {
        step('merge', `Rebased ${branch} onto origin/${defaultBranch}`);
      }
    } else {
      step('merge', `Merging origin/${defaultBranch}...`);
      const mergeR = await execGit(
        'merge',
        vars,
        withFarmGitConfig(
          `cd ${shellQuote(vars.remoteRepo)} && git merge ${shellQuote(`origin/${defaultBranch}`)} --no-edit 2>&1`,
        ),
      );
      const mergeConflict = /CONFLICT|merge failed|Automatic merge failed/i.test(
        mergeR.stdout + mergeR.stderr,
      );
      if (mergeConflict) {
        const abortCmd = linkedWorktree
          ? `cd ${shellQuote(vars.remoteRepo)} && git merge --abort 2>/dev/null`
          : `cd ${shellQuote(vars.remoteRepo)} && git merge --abort 2>/dev/null; git checkout ${defaultBranch} 2>/dev/null`;
        await execGit('abort-merge', vars, withFarmGitConfig(abortCmd));
        if (softFailIntegration) {
          await resetToOriginBranch(
            `Merge origin/${defaultBranch} conflicted — reviewing branch at origin/${branch} instead`,
          );
        } else {
          throw new Error(`Merge conflict — PR author must rebase/merge ${defaultBranch}`);
        }
      } else {
        step('merge', `Merged origin/${defaultBranch} into ${branch}`);
      }
    }
  }

  // 3. Fixtures — after checkout/reset/merge so tracked fixture outputs (for
  // example AGENTS.md) survive branch resets, but before dependency install so
  // project setup files such as .tool-versions are in place. Profile-gated
  // inside syncFixtures.
  await syncFixtures();
  // Fixture packs can replace info/exclude; keep generated namespaces excluded.
  await excludeSlotScaffolding(vars, projectJson);

  // 3b. Install deps. Always install after a checkout when the phase is
  // enabled: skip-heuristics (lockHash before/after, .yarn-state.yml present)
  // miss the common case where a slot inherits node_modules from a prior
  // branch whose yarn.lock had different deps. `yarn install --immutable` is a
  // fast no-op when node_modules already matches the lock, so the cost of
  // always running is bounded; the cost of skipping incorrectly is a 240s
  // preflight timeout on the next webpack run. Profiles that skip this phase
  // declare deps_current so the fallback chain catches stale trees.
  // Tracked files must leave prepare as checkout and fixtures left them; a step
  // that rewrites one fails here, naming it, instead of at run completion.
  let trackedBaseline =
    phaseEnabled('deps') || phaseEnabled('preflight') || phaseEnabled('health')
      ? await snapshotTrackedFiles()
      : null;
  if (
    !trackedBaseline &&
    (phaseEnabled('deps') || phaseEnabled('preflight') || phaseEnabled('health'))
  )
    step(
      'tracked-files',
      'Tracked-file check skipped: the slot is not the root of a git work tree',
    );
  if (trackedBaseline?.unmerged)
    step(
      'tracked-files',
      'The index has unmerged entries: only HEAD and branch are checked until they are resolved',
    );
  if (!phaseEnabled('deps')) {
    step('deps', `Deps install skipped (profile ${profileName()})`);
  } else {
    const installCmd = expandPrepareHook('post_merge_install') || 'yarn install --frozen-lockfile';
    // A run on an existing PR branch must start even when that branch's lockfile drifted: fixing
    // it may be the run's job. The install hook reads the flag and may update the lockfile.
    const driftAllowed = lockfileDriftAllowed(params.flowType, workBranchPublished);
    const driftEnv = driftAllowed ? 'export FARMSLOT_PREPARE_LOCKFILE_DRIFT=allow; ' : '';
    checkAborted();
    step('deps', `Installing deps: ${installCmd}`);
    const depsLogPath = phaseLog('deps');
    let depsLastOutputAt = Date.now();
    const depsHeartbeat = setInterval(() => {
      const notice = prepareSilenceNotice(Date.now() - depsLastOutputAt);
      if (notice) step('deps', notice);
    }, 30_000);
    let installR;
    try {
      installR = await runPrepareCommand(
        vars,
        depsLogPath,
        withProfileEnv(
          `cd ${shellQuote(vars.remoteRepo)} && ${driftEnv}${applyCommandEnv(installCmd)}`,
        ),
        {
          cwd: vars.remoteRepo,
          timeout: depsTimeoutMs,
          signal,
          windowLabel,
          phase: 'deps',
          onOutput: (outputStream, data) => {
            depsLastOutputAt = Date.now();
            stream.output(outputStream === 'stderr' ? 'stderr' : 'stdout', data);
          },
        },
      );
    } finally {
      clearInterval(depsHeartbeat);
    }
    // A hook prints LOCKFILE_DRIFT_FALLBACK_MARKER once it updated the lockfile: a failure after
    // that is not drift. A lockfile change is accepted only when drift is in the log.
    const depsLog = driftAllowed || installR.exitCode !== 0 ? await readLogTail(depsLogPath) : '';
    const fellBack = depsLog.includes(LOCKFILE_DRIFT_FALLBACK_MARKER);
    const drift = installR.exitCode !== 0 && !fellBack ? lockfileDrift(depsLog) : null;
    const driftSeen = fellBack || lockfileDrift(depsLog) !== null;
    if (installR.exitCode !== 0) {
      const setupDetail = installR.stderr.trim();
      const setupFailed = /^(tmux |stage prepare)/.test(setupDetail);
      const err: PrepareCommandError = new Error(
        setupFailed
          ? `prepare deps setup failed: ${setupDetail} — log: ${depsLogPath}`
          : drift
            ? `lockfile drift${driftAllowed ? ' on PR branch' : ''}: ${drift.package ?? 'a dependency'} in package.json does not match the lockfile (${installCmd} failed, exit ${installR.exitCode}); ${driftAllowed ? `commit the updated lockfile on ${branch ?? 'the branch'}` : `a ${params.flowType ?? 'prepare'} run on ${workBranchPublished ? 'a published' : 'a new'} branch may not update it, so fix the lockfile on the branch`} — log: ${depsLogPath}`
            : `${installCmd} failed (exit ${installR.exitCode}) — log: ${depsLogPath}`,
      );
      err.failedCommand = installCmd;
      err.failedLogPath = depsLogPath;
      if (drift && !setupFailed) err.failureKind = 'lockfile-drift';
      throw err;
    }
    // Record the lockfile hash so deps_current precondition checks can prove
    // the installed tree matches the checked-out lockfiles.
    trackedBaseline = await checkTrackedFiles(
      trackedBaseline,
      'deps',
      installCmd,
      driftAllowed && driftSeen
        ? async (file) =>
            isLockfile(file) &&
            (
              await execGit(
                'probe-rewritten-lockfile',
                vars,
                withFarmGitConfig(lockfileRewrittenCommand(vars.remoteRepo, file)),
              )
            ).exitCode === 0
        : undefined,
    );
    await execOnSlot(vars, buildDepsSentinelWriteCommand(vars.remoteRepo, runtimeDir));
    step('deps', `Dependencies installed (log: ${depsLogPath})`);
  }

  // An eval trial's harness install is an intended change; later phases are checked against it.
  if ((await installEvalRecipeHarness()) && trackedBaseline) {
    trackedBaseline = await snapshotTrackedFiles(trackedBaseline);
    if (!trackedBaseline) {
      const message = `eval recipe harness install left ${vars.remoteRepo} without its git work tree on ${vars.slotId}`;
      step('tracked-files', message);
      throw new Error(message);
    }
  }

  // Native workers have no terminal session. Project preparation still runs normally.
  let session: string | undefined;
  if (!params.runId || getRun(params.runId)?.transport !== 'native') {
    session = await resolveTmuxSession(vars.slotId, vars);
    const tmuxR = await execOnSlot(
      vars,
      tmuxShellSnippet(`has-session -t ${shellQuote(session)} 2>/dev/null`),
    );
    if (tmuxR.exitCode === 0) {
      step('tmux', `tmux session ${session} exists`);
    } else {
      await execOnSlot(
        vars,
        tmuxShellSnippet(
          `new-session -d -s ${shellQuote(session)} -c ${shellQuote(vars.remoteRepo)}`,
        ),
      );
      step('tmux', `Created tmux session ${session}`);
    }
  }

  // 4b. Materialize checkout-local .env.ports from pool-owned resources
  //     (MANUAL-000085). Slots that declare resources.dev-server.vite_port get
  //     the file written BEFORE the sandbox preflight so a fresh checkout never
  //     fails on hand-created state. Operator-port collisions fail the prepare.
  const sandboxPorts = resolveSandboxPorts(vars.resourceVars, vars.slotId);
  if (sandboxPorts) {
    assertNoOperatorCollision(sandboxPorts, operatorPortsFromEnv(), vars.slotId);
    // loadMachineSlots reads the SAME pool dir every slot-config lookup uses
    // (honors FARMSLOT_POOL_DIR) and throws when the machine has no pool —
    // the sibling check must fail closed, never silently pass on a miss.
    const machineSlots = await loadMachineSlots(vars.machine);
    const siblings = machineSlots.map((slot) =>
      siblingPortsFromDevServer(slot.id, slot.resources?.['dev-server']),
    );
    assertNoSiblingCollision(sandboxPorts, siblings, vars.slotId);
    const envPortsPath = `${vars.remoteRepo}/.env.ports`;
    const existingR = await execOnSlot(vars, `cat ${shellQuote(envPortsPath)} 2>/dev/null || true`);
    const rendered = renderEnvPorts(
      existingR.stdout.trim() === '' ? null : existingR.stdout,
      sandboxPorts,
      vars.slotId,
    );
    const printfArgs = rendered
      .split('\n')
      .slice(0, -1)
      .map((line) => shellQuote(line))
      .join(' ');
    const writeR = await execOnSlot(
      vars,
      `printf '%s\\n' ${printfArgs} > ${shellQuote(envPortsPath)}`,
    );
    if (writeR.exitCode !== 0) {
      throw new Error(
        `Failed to write ${envPortsPath} on ${vars.slotId}: ${writeR.stderr.trim() || `exit ${writeR.exitCode}`}`,
      );
    }
    step(
      'ports',
      `.env.ports provisioned from pool (gateway ${sandboxPorts.gatewayPort}, vite ${sandboxPorts.vitePort})`,
    );
  }

  // 5a. Kill any pre-existing dev server so preflight starts with a clean port.
  //     Prevents port conflict when preflight's expo build briefly spawns its own
  //     bundler on the same port — the post-build port-free check would otherwise
  //     see our pre-existing Metro and abort.
  //     Skipped when the profile overrides the preflight hook: a profile-supplied
  //     preflight (e.g. relaunch) owns the dev-server lifecycle and typically
  //     exists to keep the warm server alive.
  const preflightOverridden = Boolean(prepareProfile?.hooks.preflight);
  if (phaseEnabled('preflight')) {
    // A cancelled run's browser session can outlive it on the slot's CDP port
    // (ADR-054 amendment, 2026-10-19). Every prepare that runs a preflight, the
    // default or a profile's own, clears it; a browser a live lease holds stays.
    const { reapSlotBrowserSession } = await import('../../run-lifecycle/browser-session-reap.js');
    const browserSurvivors = await reapSlotBrowserSession(vars);
    if (browserSurvivors) throw new Error(browserSurvivors);
  }
  if (phaseEnabled('preflight') && !preflightOverridden) {
    const devServerPort = vars.resourceVars.port;
    const devServerCleanup = buildDevServerPortCleanup(devServerPort, slotIsLocal);
    if (devServerCleanup.command) {
      await execOnSlot(vars, devServerCleanup.command, vars.remoteRepo);
      step('preflight', 'Killed pre-existing dev server');
    } else if (devServerCleanup.skippedReason) {
      step('preflight', devServerCleanup.skippedReason);
    }
  } else if (phaseEnabled('preflight')) {
    step('preflight', 'Dev-server port cleanup skipped: profile overrides the preflight hook');
  }

  // 5b. Run preflight
  if (!phaseEnabled('preflight')) {
    step('preflight', `Preflight skipped (profile ${profileName()})`);
  }
  let preflightHook = phaseEnabled('preflight') ? expandPrepareHook('preflight') : '';
  if (preflightHook && opts?.stripClean) {
    preflightHook = preflightHook.replace(/\s*--clean\b/g, '');
    step('preflight', 'Recovery mode — skipping --clean rebuild');
  }
  // A pinned preflight installs the build of this commit and reports it in a receipt.
  // An older receipt must not stand in for one this preflight did not write.
  const receiptPath = path.posix.join(vars.remoteRepo, runtimeDir, PREPARE_ARTIFACT_RECEIPT);
  const pinnedBaseSha = (): string => {
    if (!resolvedStartRef)
      throw new Error('A pinned prepare reached preflight with no resolved start');
    return resolvedStartRef.resolvedSha;
  };
  const readReceipt = (): Promise<string | null> => slotReadFileIfExists(vars, receiptPath);
  if (pinned) await deleteStaleReceipt(vars, receiptPath);
  if (preflightHook) {
    const preflightPidPath = path.join(vars.remoteRepo, runtimeDir, 'preflight.pid');
    const preflightIdentityPath = prepareIdentityPath(vars.remoteRepo, runtimeDir);
    const preflightScope = randomUUID().replaceAll('-', '');
    const rawCleanupPatterns = getProjectFieldRaw(projectJson, 'cleanup_patterns');
    const cleanupPatterns = Array.isArray(rawCleanupPatterns)
      ? rawCleanupPatterns.map((p) => expandTemplate(String(p), vars, projectVars)).filter(Boolean)
      : [];
    await clearStalePrepareProcess(vars, preflightPidPath, 'preflight', cleanupPatterns);
    checkAborted();
    step('preflight', `Running preflight (${devServerName})...`);
    console.log(`[prepare] preflight hook: ${preflightHook}`);
    const preflightLogPath = phaseLog('preflight');
    let currentPreflightPhase = '';
    let phaseBuffer = '';
    const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const varExports: string[] = [
      ...prepareHookEnvExports(profileName(), params.flowType),
      ...(pinned ? [`export FARMSLOT_PREPARE_BASE_SHA=${shellQuote(pinnedBaseSha())}`] : []),
    ];
    for (const [rawKey, rawValue] of Object.entries(params.vars ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey)) {
        throw new Error(`Invalid --var key '${rawKey}' (must match [A-Za-z_][A-Za-z0-9_]*)`);
      }
      varExports.push(
        `export FARMSLOT_VAR_${rawKey.toUpperCase()}=${shellQuote(String(rawValue))}`,
      );
    }
    const wrappedPreflightHook = [
      `PREP_PID_FILE=${shellQuote(preflightPidPath)}`,
      `echo $$ > "$PREP_PID_FILE"`,
      `cleanup_prepare_pid(){ rm -f "$PREP_PID_FILE"; }`,
      `trap cleanup_prepare_pid EXIT INT TERM`,
      ...varExports,
      applyCommandEnv(
        `export FARMSLOT_PREPARE_SCOPE=${shellQuote(preflightScope)} && ${preflightHook}`,
      ),
    ].join('; ');

    // Build log tailing: watch preflight log files so heavy build output
    // (expo/xcodebuild) is streamed through the same emit pathway.
    // Local slots only — remote needs agent fs.watch support.
    const logWatchers: FSWatcher[] = [];
    if (slotIsLocal) {
      const prefLogConfig = getProjectFieldRaw(projectJson, 'preflight_logs');
      if (Array.isArray(prefLogConfig)) {
        for (const logTemplate of prefLogConfig) {
          const logFilePath = path.join(
            vars.remoteRepo,
            expandTemplate(logTemplate, vars, projectVars),
          );
          let offset = 0;
          try {
            offset = (await fsStat(logFilePath)).size;
          } catch {
            /* file doesn't exist yet */
          }
          let reading = false;
          const readNew = async () => {
            if (reading) return; // prevent concurrent reads on rapid change events
            reading = true;
            try {
              const chunk = await readPrepareLogTailChunk(logFilePath, offset);
              offset = chunk.offset;
              if (chunk.output) stream.output('stdout', chunk.output);
            } catch {
              /* file may not exist yet */
            }
            reading = false;
          };
          const w = chokidarWatch(
            logFilePath,
            gatewayChokidarOptions({ persistent: false, ignoreInitial: true }),
          );
          w.on('add', readNew);
          w.on('change', readNew);
          logWatchers.push(w);
        }
      }
    }

    let preflightR;
    try {
      preflightR = await runPrepareCommand(vars, preflightLogPath, wrappedPreflightHook, {
        cwd: vars.remoteRepo,
        timeout: preflightTimeoutMs,
        signal,
        windowLabel,
        phase: 'preflight',
        prepareScope: { token: preflightScope, identityPath: preflightIdentityPath },
        onOutput: (outputStream, data) => {
          stream.output(outputStream === 'stderr' ? 'stderr' : 'stdout', data);
          phaseBuffer += stripAnsi(data);
          const lines = phaseBuffer.split('\n');
          phaseBuffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            const phaseMatch = line.match(/\[(\d+)\/(\d+)\]\s*(.+)$/);
            if (!phaseMatch) continue;
            currentPreflightPhase = `[${phaseMatch[1]}/${phaseMatch[2]}] ${phaseMatch[3].trim()}`;
            step('preflight', `Running preflight (${devServerName}) — ${currentPreflightPhase}`);
          }
        },
      });
    } finally {
      for (const w of logWatchers) await w.close();
    }

    stream.output('stdout', `prepare log: ${preflightLogPath}\n`);
    if (preflightR.exitCode !== 0) {
      console.log(
        `[prepare] preflight failed (exit ${preflightR.exitCode}) log=${preflightLogPath}`,
      );
      const phaseLabel = currentPreflightPhase ? ` during ${currentPreflightPhase}` : '';
      // preflightR.stderr carries the "window killed (SIGHUP/SIGTERM)" hint when
      // the tmux window was torn down externally, so an operator sees the real
      // cause instead of an opaque preflight failure.
      const setupDetail = preflightR.stderr.trim();
      const setupFailed = /^(tmux |stage prepare)/.test(setupDetail);
      const killHint = setupDetail ? ` — ${setupDetail}` : '';
      const err: PrepareCommandError = new Error(
        setupFailed
          ? `prepare preflight setup failed: ${setupDetail} — log: ${preflightLogPath}`
          : `Preflight failed${phaseLabel} (exit ${preflightR.exitCode})${killHint} — log: ${preflightLogPath}`,
      );
      err.failedCommand = preflightHook;
      err.failedLogPath = preflightLogPath;
      err.failedPhase = currentPreflightPhase || undefined;
      // The preflight failure is the error the operator needs; a record that
      // cannot be read on top of it rides along instead of replacing it.
      try {
        await persistReadiness();
      } catch (readinessError) {
        err.readinessError = readinessError;
        console.log(
          `[prepare] readiness record not persisted after the failed preflight: ${readinessError instanceof Error ? readinessError.message : String(readinessError)}`,
        );
      }
      err.relatedLogs = [
        path.join(vars.remoteRepo, runtimeDir, 'metro.log'),
        ...(vars.platform === 'ios'
          ? [path.join(vars.remoteRepo, runtimeDir, 'ios-expo-build.log')]
          : [path.join(vars.remoteRepo, runtimeDir, 'android-build.log')]),
      ];
      err.relatedLogsOnGateway = slotIsLocal;
      // A pinned preflight that refused the build says why in its receipt; that
      // reason, not the bare exit code, is what the operator needs.
      // Best effort: the preflight error stays primary if the receipt cannot be read.
      const refusal = pinned
        ? receiptRefusal(parseJsonObject(await readReceipt().catch(() => null)))
        : undefined;
      if (refusal) err.message = `Pinned build refused: ${refusal} — log: ${preflightLogPath}`;
      throw err;
    }
    const phaseSuffix = currentPreflightPhase ? ` after ${currentPreflightPhase}` : '';
    step('preflight', `Preflight completed${phaseSuffix} (log: ${preflightLogPath})`);

    // Open a dedicated tmux window that live-tails the project's dev-server log,
    // so operators attached to the slot session (or the Command Center slot
    // terminal) get streaming dev-server feedback without hand-typing a tail.
    // Profiles that skip preflight and projects without health.dev_server_log
    // intentionally skip this window.
    const devServerLogPath = resolveDevServerLogPath(projectJson, vars, projectVars);
    if (devServerLogPath && session) {
      const tail = await openDevServerLogTailWindow(vars, session, devServerLogPath);
      step('preflight', tail.detail);
    }
  }

  // Read outside the preflight block: a pinned profile with no preflight wrote no
  // receipt, and that fails the prepare like any other missing receipt.
  let prepareArtifact: SlotPrepareResult['prepareArtifact'];
  if (pinned) {
    const baseSha = pinnedBaseSha();
    const receiptLogPath = preflightHook ? phaseLog('preflight') : undefined;
    const receiptRejection = (message: string, cause?: unknown): PrepareCommandError => {
      const error: PrepareCommandError = new Error(
        `${message}${receiptLogPath ? ` — log: ${receiptLogPath}` : ''}`,
        cause === undefined ? undefined : { cause },
      );
      if (receiptLogPath) error.failedLogPath = receiptLogPath;
      return error;
    };
    let artifact: ReturnType<typeof checkPrepareArtifactReceipt>;
    try {
      artifact = checkPrepareArtifactReceipt(await readReceipt(), {
        kind: pinned.kind,
        baseSha,
        platform: vars.platform,
      });
    } catch (error) {
      throw receiptRejection(error instanceof Error ? error.message : String(error), error);
    }
    // A prepare replay keeps the worker's commits, so a source build may sit on a
    // descendant of the start; anything else is a build of some other commit.
    const sourceRefusal =
      artifact.kind === 'source'
        ? await sourceBuildRefusal(vars.remoteRepo, baseSha, artifact.revision, (command) =>
            execGit('verify-source-build', vars, withFarmGitConfig(command)),
          )
        : undefined;
    if (sourceRefusal) throw receiptRejection(sourceRefusal);
    prepareArtifact = { ...artifact, installedAt: new Date().toISOString() };
    step(
      'preflight',
      `Pinned build installed: ${artifact.kind}${artifact.runId ? ` run ${artifact.runId}` : ''} at ${artifact.revision} for start ${baseSha}`,
    );
  }

  trackedBaseline = await checkTrackedFiles(
    trackedBaseline,
    'preflight',
    preflightHook || 'prepare steps after deps',
  );

  // 6. Verify health
  const healthHook = phaseEnabled('health') ? expandPrepareHook('health_check') : '';
  if (!phaseEnabled('health')) {
    step('health', `Health check skipped (profile ${profileName()})`);
  }
  if (healthHook) {
    step('health', 'Verifying health...');
    const unlockHook = expandPrepareHook('unlock');
    const healthValue = await verifyPrepareHealth(
      vars,
      {
        health: withProfileEnv(applyCommandEnv(healthHook)),
        unlock: unlockHook ? withProfileEnv(applyCommandEnv(unlockHook)) : '',
        parse: getProjectField(projectJson, 'health.parse_health'),
        failedCommand: healthHook,
      },
      readyIndicator,
      step,
      { signal },
    );
    step('health', `Health check — ${healthValue}`);
    await checkTrackedFiles(trackedBaseline, 'health', healthHook);
  }

  // Operator-driven warm switch: bind this run to the slot so resume / recipe
  // replay target it (the recipe-rerun gate accepts a slot whose current_run_id
  // is this run and which is not mid-worker). Pure association — no pipeline
  // re-drive, unlike run.activateOnSlot. Compare-and-set so a direct RPC can
  // never stomp a slot another run already owns (a free or self-owned slot is
  // the only safe target).
  if (params.bindRunId) {
    await bindRunToSlot(params, vars, step);
  }

  await persistReadiness();

  // Keep the cached slot.branch truthful: prepare just put HEAD on `branch`, so
  // persist it. Otherwise the cache only refreshes on a full deep slot-check and
  // drifts after a cheap warm switch (state-on-write).
  if (branch) {
    await updateSlotStatus(params.slotId, { branch });
  }

  return {
    prepared: true,
    profile: {
      selected: prepareProfile.name,
      ...(params.prepareProfile ? { requested: params.prepareProfile } : {}),
      fallbacks: profileSelection.fallbacks,
    },
    ...(resolvedStartRef ? { startRef: resolvedStartRef } : {}),
    ...(resolvedStackBase ? { stackBase: resolvedStackBase } : {}),
    ...(lockfilesRewritten.length ? { lockfilesRewritten } : {}),
    ...(keptBranches.length ? { keptBranches } : {}),
    ...(prepareArtifact ? { prepareArtifact } : {}),
    ...(tempScrub ? { tempScrub } : {}),
  };
}

// ─── slotRelease — native TS port of release-slot.sh ───
