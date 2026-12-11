// index.ts — Gateway daemon entry point
// Starts HTTP + WebSocket server on port 7777
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import { dirname, resolve } from 'node:path';

import {
  type EvalTrialStartParams,
  Events,
  Methods,
  primaryRoleForFlow,
  providerAccountsChangedKeys,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { gatewayLogPath, startServiceLogCap } from '@farmslot/protocol/node/service-log';

import './projects/gateway-status-process.js';

import { setTriagePilotObservationGuard } from './assessment/failure-triage/pilot-evidence.js';
import {
  initAutoRecovery,
  routeEventToAutoRecovery,
  scanFailedRunsForAutoRecovery,
} from './auto-recovery/watcher.js';
import { initAutoRecycle } from './automation/auto-recycle.js';
import { onBranchChange, startBranchWatchers } from './automation/branch-watcher.js';
import {
  assertQueueClaimHeld,
  getQueueSnapshot,
  initDispatchQueue,
  loadQueue,
  queuedRunCreateParams,
  removeQueueItemInternalNow,
  stampQueueItemRunId,
  stampQueueItemRunIdNow,
} from './backlog/dispatch-queue.js';
import {
  assertPRQueueAdmission,
  recordPRQueueRun,
  refreshPRQueueAdmission,
} from './backlog/pr-admission.js';
import {
  initBacklogStore,
  loadBacklog,
  markBacklogRunObserved,
  markBacklogRunReleased,
  markBacklogRunStarted,
} from './backlog/store.js';
import { checkDailyAutosave, ensureCopilotDirs } from './chat/chat-memory.js';
import { getAllSessions, initChatStore } from './chat/chat-store.js';
import { initCopilotObserver, routeEventToObserver } from './chat/copilot-observer.js';
import { initCIMonitor } from './ci-monitor/service.js';
import { initCopilotRuntime } from './copilot-runtime/controller.js';
import { loadGatewayEnvFiles } from './core/env-loader.js';
import { beginGatewayShutdown, isGatewayShuttingDown } from './core/gateway-shutdown.js';
import { extractCertSanEntries, loadGatewayTlsMaterial } from './core/gateway-tls.js';
import { isGatewayTestProcess } from './core/isolated-test-path.js';
import {
  getGatewayListenSnapshot,
  setGatewayListenAddress,
  setGatewayTlsListenPort,
} from './core/listen-address.js';
import { loadEvalSuiteCaps } from './evals/suite-cap-store.js';
import {
  getMachineHealth,
  rehydratePressureHistory,
  startLocalCollection,
} from './fleet/node-health.js';
import { startIdleDevServerSweep, stopIdleDevServerSweep } from './fleet/resource-manager.js';
import {
  farmslotRoot,
  getCachedFleet,
  isValidSafetyTier,
  loadFleetStatus,
  loadProjectConfig,
  setBranchOverlay,
  setTaskProgressOverlay,
  startFileWatcher,
  statusFile,
} from './fleet/state.js';
import { backgroundHost } from './host-services/background/client.js';
import secretScan from './host-services/secret-scan.js';
import {
  startGitHubAccountsObservation,
  wakeGitHubAccountsObservation,
} from './integrations/github-accounts.js';
import { loadBindingsCache } from './integrations/github-bindings-cache.js';
import { initGitHubClient } from './integrations/github-client.js';
import { initPrLinkage } from './integrations/pr-linkage.js';
import { setFeedbackMonitorSource } from './intelligence/feedback-candidates.js';
import { initImprovementEngine } from './intelligence/improvement-engine.js';
import { warmPiModels } from './llm/index.js';
import { startDetachedCiWatchPoller } from './machine-parking/detached-ci-watch.js';
import { reconcileMachineParking } from './machine-parking/recovery.js';
import { refreshBranches } from './methods/dispatch.js';
import { assertPressureAdmissionConfigValid } from './methods/dispatch/pressure-admission.js';
import { assertDispatchPressureAdmissionEnvValid } from './methods/dispatch/pressure-admission-control.js';
import { isFreeSlot } from './methods/dispatch/slot-scoring.js';
import { serveRunArtifactRequest } from './methods/filesystem.js';
import { fleetHealthRefresh, isFleetCheckedAtStale, isFleetRefreshDue } from './methods/fleet.js';
import {
  startGatewayUpdateObservation,
  wakeGatewayUpdateObservation,
} from './methods/gateway-status.js';
import { tryDispatchWorkspaceHttpFile } from './methods/native-workspace-file.js';
import { fetchPRList } from './methods/pr.js';
import {
  startPRDetailObservations,
  wakePRDetailObservations,
} from './methods/pr/detail-observations.js';
import {
  loadPRListCache,
  notifyPRListInterest,
  startPRListRefresher,
} from './methods/pr/list-cache.js';
import { initPRPush } from './methods/pr-push.js';
import { initPRRuleDispatch, initPRRules } from './methods/pr-rules.js';
import { initPRMonitorDispatch, initPRMonitoring, monitorsSnapshot } from './methods/pr-watch.js';
import {
  startProviderAccountsObservation,
  wakeProviderAccountsObservation,
} from './methods/provider-accounts.js';
import { resolveCreateSafetyTier } from './methods/run.js';
import { resumeBlockedRunWhoseWorkerContinued } from './methods/run/replay-step.js';
import { startRunRetention } from './methods/run/retention.js';
import {
  startRunnerModelCatalogObservation,
  wakeRunnerModelCatalogObservation,
} from './methods/runner-models.js';
import {
  getRuntimeCapabilityRegistry,
  initRuntimeCapabilities,
} from './methods/runtime-capabilities.js';
import { initRuntimePosture } from './methods/runtime-posture.js';
import { reconcileStalePrepareLocks } from './methods/slot.js';
import { isUiBundleRoute, serveStaticUi, serveUiBundleRoute } from './methods/static-ui.js';
import { wireGatewayDomainPorts } from './methods/wire-domain-ports.js';
import { startMonitor } from './observability/fleet-monitor.js';
import { measureGatewayHttpRequest, recordGatewayHttpRoute } from './observability/performance.js';
import { servePerformanceMetrics } from './observability/performance-http.js';
import { notifyPublicationGateStall } from './observability/publication-gate-notification.js';
import { resourceRevisions } from './resources/revisions.js';
import { upstreamObservers } from './resources/upstream-observers.js';
import { initReview } from './review/orchestrator.js';
import { roadmapRoot, setRoadmapObservationGuard } from './roadmap/store.js';
import { watchRoadmapItems } from './roadmap/watcher.js';
import { initRunCompletion } from './run-completion/orchestrator.js';
import {
  initializeRunBundleStore,
  stopRunBundleStoreWatch,
} from './run-completion/retained-artifacts.js';
import {
  initRunEngine,
  rearmPublicationReviewRecoveryForRun,
  recoverActiveRuns,
  startOrphanReconciler,
  suspendPublicationReviewRecoveryForRun,
} from './run-engine/orchestrator.js';
import { backfillMissingRunLinks } from './run-engine/run-links.js';
import { initRunMonitor } from './run-engine/run-monitor.js';
import { scheduledGraphOf } from './run-engine/stack-base.js';
import { withRunSettlementLane } from './run-lifecycle/broadcast-lanes.js';
import { runnerRequiresNativeTransport } from './runners/registry.js';
import { warmRunListVersions } from './runs/list-version.js';
import { getAllRuns, getRun, loadAllRuns } from './runs/store.js';
import { assertHostPressureAdmissionEnvValid } from './runtime-capabilities/host-pressure-config.js';
import { reconcileRuntimeCapabilityLeases } from './runtime-capabilities/recovery.js';
import {
  assertGatewayBindAllowed,
  authorizeHttpRequest,
  createGatewayAuthRuntime,
  initializeGatewayIdentity,
  latchActivationForExposure,
  shouldTrustProxyHeaders,
  startCredentialFreshnessPolling,
} from './security/auth.js';
import { authorizeQueuedOriginator } from './security/authorization.js';
import { registerGatewayPresence } from './security/gateway-presence.js';
import { requireNativeProfileOwner } from './security/native-worker-owner.js';
import { applyGatewayCors } from './security/origin.js';
import { runWithSessionOriginator, runWithWorkOriginator } from './security/work-originator.js';
import { isDropHttpRoute, serveDropHttpRequest } from './server/clip-http.js';
import { initializeSources, stopSourceReconciliation } from './sources/runtime.js';
import { onTaskProgress, onWorkerSignal, startWatchingActiveSlots } from './tasks/watcher.js';
import { applyRunningWorkerSignalToContext } from './tasks/worker-signal-context.js';
import { handleVoiceTranscribeHttpRequest } from './voice/stt.js';
import {
  initWorkGraphStore,
  loadWorkGraphs,
  schedulerTick,
  startWorkGraphBackgroundTick,
} from './work-graph/store.js';
import {
  broadcast,
  broadcastEvent,
  broadcastPrincipalEvent,
  createWebSocketServer,
  disposeServerResourceObservations,
  hasConnectedViewers,
  initServerGlobals,
} from './server.js';
import { handleGitHubWebhook, handleJiraWebhook, setGitHubRuleEventRouter } from './webhook.js';

const PORT = Number(process.env.GATEWAY_PORT) || 7777;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH means stale lock; EPERM still means a live process owns the PID.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireGatewaySingletonLock(): () => void {
  const lockPath = currentFarmPaths('gateway').state.gatewayLock;
  mkdirSync(dirname(lockPath), { recursive: true });

  for (;;) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}\n`, 'utf-8');
      return () => {
        if (!existsSync(lockPath)) return;
        const lockedPid = Number(readFileSync(lockPath, 'utf-8').trim());
        if (lockedPid === process.pid) unlinkSync(lockPath);
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      let existingPid = NaN;
      try {
        existingPid = Number(readFileSync(lockPath, 'utf-8').trim());
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw readErr;
      }
      if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
        if (processIsAlive(existingPid)) {
          throw new Error(
            `Gateway already running for ${farmslotRoot()} on port ${PORT} (pid ${existingPid}). ` +
              `Stop the stale gateway before starting another instance to avoid split-brain run state.`,
          );
        }
      }
      // Existing lock is stale or malformed. Remove it and retry the atomic create;
      // if another process wins the race, the next openSync('wx') sees EEXIST.
      try {
        unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
      }
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
}
const ENABLE_BRANCH_WATCHERS =
  process.env.FARMSLOT_BRANCH_WATCHERS === '1' || process.env.FARMSLOT_BRANCH_WATCHERS === 'true';
const ENABLE_LOCAL_HEALTH_POLL =
  process.env.FARMSLOT_LOCAL_HEALTH_POLL === '1' ||
  process.env.FARMSLOT_LOCAL_HEALTH_POLL === 'true';
const STARTUP_BRANCH_PREWARM =
  process.env.FARMSLOT_STARTUP_BRANCH_PREWARM === '1' ||
  process.env.FARMSLOT_STARTUP_BRANCH_PREWARM === 'true';
// Control-plane orchestration (run recovery, auto-recovery, prepare-lock reconcile,
// orphan reconciler). MUST stay off for per-worktree validation/recipe stacks: those
// share the operator's FARMSLOT_RUNS_DIR, so if they orchestrate they recover the
// operator's in-flight runs and re-drive prepare — whose pre-launch sweep kills the
// operator's live prepare-* tmux window (deterministic prepare failure on fresh boot).
// Only the operator/primary gateway orchestrates; sandbox-dev.sh sets the disable flag.
const ENABLE_ORCHESTRATION = process.env.FARMSLOT_DISABLE_ORCHESTRATION !== '1';

async function main(): Promise<void> {
  // Fail loud, once, before anything binds: a typo'd admission mode must stop
  // the gateway here rather than be ignored on every later read.
  assertHostPressureAdmissionEnvValid();
  assertDispatchPressureAdmissionEnvValid();
  assertPressureAdmissionConfigValid();
  // Preserve explicit FARMSLOT_HOME from the process launcher so checkout .env cannot redirect
  // credential/run state away from the locked home. Also preserve GATEWAY_HOST when explicitly
  // pinned by the launchd service plist (FARMSLOT_PIN_GATEWAY_HOST=1) so .env cannot silently
  // widen a loopback-only service install to LAN, while keeping .env precedence for farmslot up.
  const pinnedFarmslotHome = process.env.FARMSLOT_HOME?.trim() || undefined;
  const pinnedGatewayHost =
    process.env.FARMSLOT_PIN_GATEWAY_HOST === '1'
      ? process.env.GATEWAY_HOST?.trim() || undefined
      : undefined;
  const releaseGatewaySingletonLock = acquireGatewaySingletonLock();
  let releaseGatewayPresence = (): void => {};
  let stopCredentialFreshnessPolling = (): void => {};
  let stopPRListCollection = (): void => {};
  let stopUpstreamInterest = (): void => {};
  let stopWorkGraphBackgroundTick = (): void => {};
  let stopDetachedCiWatch = (): void => {};
  let stopGatewayUpdateCollection = async (): Promise<void> => {};
  let stopGitHubAccountsCollection = async (): Promise<void> => {};
  let stopPRDetailCollection = async (): Promise<void> => {};
  let stopRunnerModelCatalogCollection = async (): Promise<void> => {};
  let stopProviderAccountsCollection = async (): Promise<void> => {};
  const releaseIdentityResources = (): void => {
    stopDetachedCiWatch();
    stopWorkGraphBackgroundTick();
    stopUpstreamInterest();
    stopPRListCollection();
    stopCredentialFreshnessPolling();
    releaseGatewayPresence();
    stopSourceReconciliation();
    disposeServerResourceObservations();
    releaseGatewaySingletonLock();
  };
  process.once('exit', releaseIdentityResources);
  const shutdown = async (code: number): Promise<void> => {
    if (isGatewayShuttingDown()) return;
    beginGatewayShutdown();
    stopDetachedCiWatch();
    stopWorkGraphBackgroundTick();
    stopIdleDevServerSweep();
    stopRunBundleStoreWatch();
    stopUpstreamInterest();
    stopPRListCollection();
    try {
      await Promise.all([
        stopGatewayUpdateCollection(),
        stopGitHubAccountsCollection(),
        stopPRDetailCollection(),
        stopRunnerModelCatalogCollection(),
        stopProviderAccountsCollection(),
        backgroundHost.stop(),
        secretScan.stop(),
      ]);
    } catch (error) {
      console.error('[gateway] Upstream observation shutdown failed:', error);
      code = 1;
    } finally {
      releaseIdentityResources();
      process.exit(code);
    }
  };
  process.once('SIGINT', () => {
    void shutdown(130);
  });
  process.once('SIGTERM', () => {
    void shutdown(143);
  });

  // Load env files from farmslot root, then $FARMSLOT_HOME/.env as a per-instance overlay
  // — force-overriding existing env vars (Node --env-file won't override, causing stale
  // values after tsx watch reload). Checkout files contain bind and node settings; home
  // overlays hold per-instance secrets. Gateway identity is read from the credential store,
  // never imported from an environment secret.
  loadGatewayEnvFiles({
    rootDir: farmslotRoot(),
    homeDir: (env) => farmslotHome(env),
    env: process.env,
    pinnedFarmslotHome,
    pinnedGatewayHost,
    pinnedGatewayPort: String(PORT),
  });
  // The log the installed launchd job appends to (farmslot gateway install); a no-op otherwise.
  startServiceLogCap(gatewayLogPath(farmslotHome()));
  // Re-validate pressure admission env settings after applying .env overlays so
  // typos in checkout or home .env fail loud before binding.
  assertHostPressureAdmissionEnvValid();
  assertDispatchPressureAdmissionEnvValid();
  assertPressureAdmissionConfigValid();

  const gatewayAuthRuntime = createGatewayAuthRuntime();
  const host =
    process.env.GATEWAY_HOST?.trim() ||
    (gatewayAuthRuntime.auth.mode === 'none' ? '127.0.0.1' : undefined);
  releaseGatewayPresence = registerGatewayPresence({
    pid: process.pid,
    farmslotRoot: farmslotRoot(),
    port: PORT,
  });
  initializeGatewayIdentity(gatewayAuthRuntime, {
    host,
    log: (message) => console.warn(`[auth] ${message}`),
  });
  if (!gatewayAuthRuntime.store.isActivated()) {
    assertGatewayBindAllowed({ auth: gatewayAuthRuntime.auth, host, port: PORT });
    if (shouldTrustProxyHeaders(gatewayAuthRuntime.store.env)) {
      throw new Error(
        'Refusing declared proxy-header trust before gateway activation; issue an admin credential offline, then restart.',
      );
    }
  }
  latchActivationForExposure(gatewayAuthRuntime, host);
  stopCredentialFreshnessPolling = startCredentialFreshnessPolling(gatewayAuthRuntime);
  setGatewayListenAddress(host, PORT);
  console.log(`[auth] gateway mode=${gatewayAuthRuntime.auth.mode}`);

  // Co-pilot observer — wraps broadcastEvent so the observer sees every event
  // without modifying any individual handler
  const originalBroadcast = broadcastEvent;
  /**
   * Everything the observed broadcast does EXCEPT the backlog and work-graph
   * lane below.
   *
   * ADR-053's transition router settles those itself, awaited and ordered, and
   * repairs a failed settle. Publishing a router-owned terminal run through the
   * observed broadcast started a second, unordered copy of the same work: the
   * scheduler could tick on a projection whose persistence was still in flight,
   * or had already failed, which is the exact ordering the router exists to
   * impose. Every other observer still runs, so nothing is lost by publishing
   * here.
   */
  const settledBroadcast = (event: string, payload: unknown): void => {
    originalBroadcast(event, payload);
    routeEventToObserver(event, payload);
    routeEventToAutoRecovery(event, payload);
  };
  const runSettlementBroadcast = withRunSettlementLane(settledBroadcast, (run) => {
    // Fire-and-forget backstop lane: markBacklogRunObserved now propagates its
    // rejection so ADR-053's transition router can report a failed settle, so
    // this caller owns its own failure handling.
    markBacklogRunObserved(run).catch((err) => {
      console.error(`[backlog] failed to observe run: ${(err as Error).message}`);
    });
    const workGraphId = scheduledGraphOf(run);
    if (workGraphId) {
      schedulerTick({ graphId: workGraphId }).catch((err) => {
        console.error(
          `[work-graph] run event reconciliation failed for ${workGraphId}: ${(err as Error).message}`,
        );
      });
    }
  });
  const observedBroadcast = (event: string, payload: unknown): void => {
    runSettlementBroadcast(event, payload);
    if (event === Events.RUN_DELETED) {
      const runId = (payload as { runId?: string }).runId;
      if (runId) {
        // run.archive of a blocked run releases the link itself first, with
        // keepNeedsAttention, so this unguarded catch-all finds item.runId already
        // cleared and touches nothing. Keep that ordering if a new RUN_DELETED
        // emitter appears: emitting before reconciling would requeue the item.
        markBacklogRunReleased(runId)
          .then((graphIds) => {
            for (const graphId of graphIds) {
              schedulerTick({ graphId }).catch((err) => {
                console.error(
                  `[work-graph] run delete reconciliation failed for ${graphId}: ${(err as Error).message}`,
                );
              });
            }
          })
          .catch((err) => {
            console.error(
              `[backlog] failed to release deleted run ${runId}: ${(err as Error).message}`,
            );
          });
      }
    }
  };

  // GitHub client — unified `gh` router with ETag/304, rate-limit broadcasts,
  // and disk-backed branch→PR bindings. Initialized before any subsystem that
  // may fire a gh call during startup (run-engine recovery, pr-linkage, etc.).
  initGitHubClient(observedBroadcast);
  loadBindingsCache();
  // Warm PR dashboard list: serve the last snapshot immediately, refresh in
  // the background while a client is connected, push changes as pr.list.updated.
  loadPRListCache();
  stopPRListCollection = startPRListRefresher((force) => fetchPRList({ force }), {
    broadcast: observedBroadcast,
    hasClients: hasConnectedViewers,
  });
  stopGatewayUpdateCollection = await startGatewayUpdateObservation({
    hasInterest: () => upstreamObservers.hasInterest(Methods.GATEWAY_STATUS),
  });
  stopGitHubAccountsCollection = startGitHubAccountsObservation({
    hasInterest: () => upstreamObservers.hasInterest(Methods.CONFIG_GITHUB_ACCOUNTS),
  });
  stopPRDetailCollection = startPRDetailObservations({
    hasInterest: (method, params) => upstreamObservers.hasInterest(method, params),
  });
  // Lazy, as the native route loads it: an eager import forms a cycle with that route.
  const { nativeObservations } = await import('./resources/native-observations.js');
  stopRunnerModelCatalogCollection = startRunnerModelCatalogObservation({
    // A native picker lists node catalogs too, so it keeps them refreshing.
    hasInterest: (runner) =>
      upstreamObservers.hasInterest(Methods.RUNNER_MODEL_CATALOG, { runner }) ||
      nativeObservations.hasCatalogInterest(),
  });
  stopProviderAccountsCollection = startProviderAccountsObservation({
    // An omitted machine selector observes every fleet machine, including later joiners.
    hasInterest: (machine) =>
      upstreamObservers.activeQueries(Methods.PROVIDER_ACCOUNTS_SNAPSHOT).some(({ params }) => {
        const machines = (params as { machines?: string[] }).machines;
        return !machines || machines.includes(machine);
      }),
    changed: (machine) => {
      for (const key of providerAccountsChangedKeys(machine)) resourceRevisions.advance(key);
    },
  });
  stopUpstreamInterest = upstreamObservers.subscribe(() => {
    notifyPRListInterest();
    // Expected source failures become retained error observations in the owning integration.
    void wakeGatewayUpdateObservation();
    void wakeGitHubAccountsObservation();
    void wakePRDetailObservations();
    void wakeRunnerModelCatalogObservation();
    void wakeProviderAccountsObservation();
  });
  // Restore PR ownership before periodic monitoring can perform its first check.
  await loadAllRuns();
  // A row the warm-up could not derive is derived again by the versions read that needs it, which
  // reports the same failure to its caller; startup does not wait for, or fail on, the warm-up.
  void warmRunListVersions(getAllRuns, getRun).catch((error: unknown) =>
    console.warn(
      `[run-list] version warm-up stopped: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  await backfillMissingRunLinks(getAllRuns());
  await initializeRunBundleStore();
  startRunRetention(observedBroadcast);
  const prMonitoring = await initPRMonitoring(
    gatewayAuthRuntime,
    broadcastPrincipalEvent,
    ENABLE_ORCHESTRATION,
  );
  // Retrospectives read persisted PR monitor incidents as feedback evidence.
  setFeedbackMonitorSource(monitorsSnapshot);
  const prRules = await initPRRules(
    gatewayAuthRuntime,
    broadcastPrincipalEvent,
    ENABLE_ORCHESTRATION,
    prMonitoring,
  );
  setGitHubRuleEventRouter((pr) => prRules.routeWebhook(pr));
  await initPRPush(
    gatewayAuthRuntime,
    prMonitoring,
    prRules,
    ENABLE_ORCHESTRATION,
    broadcastPrincipalEvent,
  );

  // Rehydrate the persisted normalized pressure ring BEFORE ordinary
  // fleet/resource recovery so pressure charts and dispatch admission
  // warm-start instead of waiting for three live 30s samples.
  rehydratePressureHistory();

  // Load initial fleet state
  const missingFile = !existsSync(statusFile);
  await initializeSources();
  await loadFleetStatus();
  await initRuntimeCapabilities(observedBroadcast);
  initRuntimePosture(observedBroadcast);
  const cached = getCachedFleet();
  // Re-bootstrap when the file is missing, the cache is empty (read failed or
  // file was corrupt), OR the snapshot is stale — a days-old status file must
  // not seed ghost prepare/dispatch hints after startup.
  const staleFile = Boolean(
    cached && cached.slots.length > 0 && isFleetCheckedAtStale(cached.checkedAt),
  );
  // A fresh snapshot already due for its refresh starts it now: the monitor's first turn is a
  // poll interval away, which can be past the threshold.
  const dueFile = Boolean(cached && cached.slots.length > 0 && isFleetRefreshDue(cached.checkedAt));
  const needsBootstrap =
    missingFile || !cached || cached.slots.length === 0 || staleFile || dueFile;

  // Initialize the engine and monitor after run ownership has been restored.
  wireGatewayDomainPorts();
  initRunEngine(observedBroadcast, settledBroadcast);
  initRunMonitor(observedBroadcast);
  const { setFileTransferBroadcast } = await import('./core/file-transfer.js');
  setFileTransferBroadcast(observedBroadcast);
  initRunCompletion(observedBroadcast);
  initImprovementEngine(observedBroadcast);
  initPrLinkage(observedBroadcast);
  initCIMonitor(observedBroadcast);
  initAutoRecycle(observedBroadcast);
  initAutoRecovery(observedBroadcast);
  if (ENABLE_ORCHESTRATION) {
    const { resumeAcceptedTaskDebriefs } = await import('./run-completion/task-debrief.js');
    resumeAcceptedTaskDebriefs();
  }

  // Co-pilot: store + workspace bootstrap + observer
  initChatStore();
  await ensureCopilotDirs();
  await initCopilotRuntime(observedBroadcast);
  initCopilotObserver(observedBroadcast);
  const { getLLMConfig } = await import('./llm/config.js');
  const llmCfg = getLLMConfig();
  console.log(
    `[chat] LLM provider: ${llmCfg.defaultProvider}, copilot: ${llmCfg.copilotModel}, intelligence: ${llmCfg.intelligenceModel} (config: ${resolve(farmslotHome(), 'llm-config.json')})`,
  );
  console.log(
    `[chat-actions] direct-issue=${process.env.COPILOT_PROPOSED_ACTIONS_DIRECT_ISSUE === '0' ? 'disabled' : 'enabled'}`,
  );

  // Daily auto-save: every 24h, summarize sessions that haven't been saved
  setInterval(
    () => {
      const sessions = getAllSessions().map((s) => ({
        id: s.id,
        messages: s.messages,
        lastSavedAt: s.lastSavedAt,
      }));
      checkDailyAutosave(sessions, broadcastEvent).catch((err) => {
        console.error(`[chat] daily auto-save error: ${(err as Error).message}`);
      });
    },
    24 * 60 * 60 * 1000,
  );
  initReview(observedBroadcast);

  // Roadmap reads become current only while the source directory is observed.
  const roadmapObservation = await watchRoadmapItems(roadmapRoot());
  setRoadmapObservationGuard(() => roadmapObservation.assertReady());

  // Load dispatch queue + init auto-dispatch
  await loadEvalSuiteCaps();
  await loadQueue();
  initBacklogStore(observedBroadcast);
  await loadBacklog();
  initWorkGraphStore(observedBroadcast);
  await loadWorkGraphs();
  schedulerTick().catch((err) => {
    console.error(`[work-graph] startup reconciliation failed: ${(err as Error).message}`);
  });

  initDispatchQueue(
    observedBroadcast,
    async (item, claim, callerRequest) => {
      const prDispatchSelection = item.prWork ? structuredClone(item) : item;
      const { withSourceRequestPlanning, queuedSourceCreationRequest } =
        await import('./sources/runtime.js');
      const projectConfig = await withSourceRequestPlanning(
        queuedSourceCreationRequest(item),
        'queue',
        () => loadProjectConfig(item.project),
      );
      const requestedSafetyTier =
        item.queueKind === 'eval-cell' &&
        isValidSafetyTier(item.evalCell?.trialStartParams.safetyTier)
          ? item.evalCell.trialStartParams.safetyTier
          : undefined;
      const effectiveSafetyTier = resolveCreateSafetyTier(
        requestedSafetyTier,
        projectConfig?.defaultSafetyTier,
      );
      const itemLabel = item.label || `${item.project}/${item.ticketOrPr} (${item.id.slice(0, 8)})`;
      const authorizeOriginator = () =>
        authorizeQueuedOriginator(
          gatewayAuthRuntime,
          item.originator,
          itemLabel,
          effectiveSafetyTier,
        );
      const creatingPrincipal = authorizeOriginator();
      const requiresNativeTransport =
        item.transport === 'native' || runnerRequiresNativeTransport(item.runner);
      if (requiresNativeTransport) {
        // A delegated static review runs as its stored native owner, not its requester.
        requireNativeProfileOwner(item.delegatedOwnerPrincipalId ?? creatingPrincipal.id);
        if (item.queueKind && item.queueKind !== 'dispatch')
          throw new Error('Native worker transport is only supported for dispatch queue items');
      }
      // runCreate/evalTrialStart await substantially before the durable store write.
      // Pass beforeCreate so assertQueueClaimHeld runs synchronously immediately
      // before createRun in the store — after those awaits, not before them.
      const beforeCreate = () => {
        assertQueueClaimHeld(claim, 'pre-durable-createRun');
        const currentPrincipal = authorizeOriginator();
        if (currentPrincipal.id !== creatingPrincipal.id)
          throw new Error('Queued worker originator changed before creation');
        if (requiresNativeTransport) {
          requireNativeProfileOwner(item.delegatedOwnerPrincipalId ?? currentPrincipal.id);
        }
        assertPRQueueAdmission(prDispatchSelection);
      };
      /** After createRun is persisted, drop the queue row and await queue disk write. */
      const dropQueueRowAfterCreate = async (runId: string) => {
        item.runId = runId;
        // Handoff complete at durable create: remove before any further awaits so
        // replay/reclaim cannot revive a cancelled sibling while this run is live.
        if (getQueueSnapshot().some((q) => q.id === item.id)) {
          await removeQueueItemInternalNow(item.id, 'dispatch-created');
        }
      };
      if (item.queueKind === 'eval-cell' && item.evalCell) {
        const cell = item.evalCell;
        const { evalTrialStart } = await import('./methods/eval.js');
        const params = cell.trialStartParams as unknown as EvalTrialStartParams;
        const result = await runWithSessionOriginator(creatingPrincipal, () =>
          evalTrialStart(
            {
              ...params,
              project: item.project,
              experimentManifestPath: cell.experimentManifestPath,
              trialId: cell.trialId,
              capGroupId: cell.capGroupId,
              suiteId: cell.suiteId,
              safetyTier: effectiveSafetyTier,
              slotId: item.slotId,
              allowedSlots:
                item.allowedSlots && item.allowedSlots.length > 0 ? item.allowedSlots : undefined,
            },
            observedBroadcast,
            {
              beforeCreate,
              afterCreateSync: (created) => {
                created.queuedAt = item.createdAt;
                stampQueueItemRunId(item.id, created.id);
              },
              durableStamp: async (created) => {
                await stampQueueItemRunIdNow(item.id, created.id);
              },
              awaitPersist: true,
              // Called inside evalTrialStart immediately after createRun is durable,
              // before package-manifest writes that can still fail.
              afterCreate: async (run) => {
                await dropQueueRowAfterCreate(run.id);
              },
            },
          ),
        );
        // Defensive: if afterCreate was not invoked (deduped path), still drop when a run id exists.
        if (result.run?.id && getQueueSnapshot().some((q) => q.id === item.id)) {
          await dropQueueRowAfterCreate(result.run.id);
        }
        return;
      }
      const { runCreate, queuedQaExpectation } = await import('./methods/run.js');
      const expectedQa = queuedQaExpectation(item);
      const runParams = queuedRunCreateParams(item, effectiveSafetyTier);
      const createQueuedRun = () =>
        runCreate(runParams, broadcastEvent, {
          ...(item.delegatedOwnerPrincipalId
            ? { reviewDelegation: { ownerId: item.delegatedOwnerPrincipalId } }
            : {}),
          prWork: item.prWork,
          workflowExecution: item.workflowExecution,
          reviewQaContract: item.reviewQaContract,
          expectedQa,
          expectedExecutionTemplate: item.executionTemplate,
          sourceCallerRequest: callerRequest,
          beforeCreateAsync: () => refreshPRQueueAdmission(prDispatchSelection),
          beforeCreate,
          afterCreateSync: (created) => {
            if (item.prWork) created.prWork = structuredClone(item.prWork);
            // A failed night stays traceable from the next one (ADR-044 Amendment 2).
            if (item.archivedPriorRunIds?.length)
              created.archivedPriorRunIds = [...item.archivedPriorRunIds];
            // The dispatch-queue wait becomes the first step's queue time.
            created.queuedAt = item.createdAt;
            stampQueueItemRunId(item.id, created.id);
          },
          durableStamp: async (created) => {
            await stampQueueItemRunIdNow(item.id, created.id);
          },
          awaitPersist: true,
        });
      const { run } = await runWithSessionOriginator(creatingPrincipal, createQueuedRun);
      await runWithSessionOriginator(creatingPrincipal, () => recordPRQueueRun(item, run));
      // Link backlog before dropping the queue row so a crash/link-persist failure
      // still leaves item.runId for startup heal (needs-attention can observe the Run).
      try {
        await markBacklogRunStarted(item, run);
      } catch (err) {
        // The run is already durable. Do not rethrow — that would requeue and
        // double-create — but still drop the queue row after logging.
        console.error(`[backlog] failed to link started run: ${(err as Error).message}`);
      }
      await dropQueueRowAfterCreate(run.id);
    },
    async (item) => {
      const runId = item.restoreRunId;
      if (!runId) {
        return {
          ok: false,
          retryable: false,
          code: 'INVALID_RESTORE_ITEM',
          reason: 'restore queue item is missing restoreRunId',
        };
      }
      const { isSlotBusyRestoreRefusal, machineParkClearRestorePending, machineParkRestoreRun } =
        await import('./machine-parking/service.js');
      const restore = await machineParkRestoreRun(runId);
      if (!restore.ok) {
        const retryable = isSlotBusyRestoreRefusal(restore.code, restore.reason);
        if (!retryable) {
          await machineParkClearRestorePending(runId).catch(() => undefined);
        }
        return { ok: false, retryable, code: restore.code, reason: restore.reason };
      }
      if (item.pendingDecisionResolution && !restore.gateReplayed) {
        const pending = item.pendingDecisionResolution;
        const { runResolveDecision } = await import('./methods/run.js');
        const originator = item.originator ?? { kind: 'system' as const };
        await runWithWorkOriginator(originator, () =>
          runResolveDecision(
            {
              runId,
              decisionId: pending.decisionId,
              actionId: pending.actionId,
              ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
              ...(pending.evidenceAttestationReason !== undefined
                ? { evidenceAttestationReason: pending.evidenceAttestationReason }
                : {}),
              ...(pending.findingsDigest !== undefined
                ? { findingsDigest: pending.findingsDigest }
                : {}),
              ...(pending.selectionData ? { selectionData: pending.selectionData } : {}),
              ...(pending.triageAssessmentId !== undefined
                ? { triageAssessmentId: pending.triageAssessmentId }
                : {}),
              ...(pending.resourcePosture !== undefined
                ? { resourcePosture: pending.resourcePosture }
                : {}),
            },
            observedBroadcast,
            pending.verifiedAttestationReceipt
              ? { deferredAttestationReceipt: pending.verifiedAttestationReceipt }
              : {},
          ),
        );
      }
      return { ok: true };
    },
  );

  initPRRuleDispatch(gatewayAuthRuntime, broadcastPrincipalEvent, ENABLE_ORCHESTRATION);
  initPRMonitorDispatch(gatewayAuthRuntime, broadcastPrincipalEvent, ENABLE_ORCHESTRATION);

  // Shared request handler for the plaintext HTTP server and (when TLS is
  // configured) the HTTPS server — identical health/file/artifact/webhook/
  // static-UI routing regardless of transport.
  const resolveWebhookPrincipal = (principalId: string) =>
    gatewayAuthRuntime.resolver.resolvePrincipalId(principalId);

  const serveHttpResource = (
    res: ServerResponse,
    resource: 'file' | 'native-workspace-file' | 'run-artifact' | 'voice-transcribe' | 'clip',
    serve: () => Promise<void>,
  ): void => {
    void serve().catch((err: unknown) => {
      console.error(`[http] ${resource} request failed: ${(err as Error).message}`);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    });
  };

  const handleHttpRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (!applyGatewayCors(req, res)) {
      res.writeHead(403);
      res.end('Forbidden origin');
      return;
    }
    if (req.method === 'OPTIONS') {
      recordGatewayHttpRoute('http.options');
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/health') {
      recordGatewayHttpRoute('http.health');
      const listen = getGatewayListenSnapshot();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptime: process.uptime(),
          // Unauthenticated: the process state only; gateway.doctor carries the failure detail.
          background: (({ state, since, restarts }) => ({ state, since, restarts }))(
            backgroundHost.status(),
          ),
          ...(listen ? { listen } : {}),
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/metrics') {
      recordGatewayHttpRoute('http.metrics');
      servePerformanceMetrics(req, res, gatewayAuthRuntime).catch((err: unknown) => {
        console.error(`[metrics] request failed: ${(err as Error).message}`);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal error' }));
      });
      return;
    }
    // Serve slot files (/api/file?) and native session workspace media (/api/native-workspace-file?)
    if (
      tryDispatchWorkspaceHttpFile(req, res, gatewayAuthRuntime, recordGatewayHttpRoute, (r, fn) =>
        serveHttpResource(res, r, fn),
      )
    ) {
      return;
    }
    // Serve run artifacts: /api/run-artifact?runId=X&path=Y (relative to task artifacts dir)
    if (req.url?.startsWith('/api/run-artifact?')) {
      recordGatewayHttpRoute('http.run-artifact');
      serveHttpResource(res, 'run-artifact', () =>
        serveRunArtifactRequest(req, res, gatewayAuthRuntime),
      );
      return;
    }
    // Serve sandboxed Drops artifacts: /api/drops/:idOrSlug/(content|grant), /drops/:idOrSlug,
    // and backwards-compatible /api/clips/:idOrSlug/(content|grant), /clips/:idOrSlug
    if (isDropHttpRoute(req.url)) {
      recordGatewayHttpRoute('http.clip');
      serveHttpResource(res, 'clip', () => serveDropHttpRequest(req, res, gatewayAuthRuntime));
      return;
    }
    // Opt-in compressed voice dictation transcription: POST /api/voice/transcribe
    if (req.url === '/api/voice/transcribe' || req.url?.startsWith('/api/voice/transcribe?')) {
      recordGatewayHttpRoute('http.voice-transcribe');
      serveHttpResource(res, 'voice-transcribe', async () => {
        if (
          await authorizeHttpRequest({
            runtime: gatewayAuthRuntime,
            req,
            res,
            resource: 'voice-transcribe',
            headerOnly: true,
          })
        ) {
          await handleVoiceTranscribeHttpRequest(req, res);
        }
      });
      return;
    }
    // Webhook endpoints
    if (req.method === 'POST' && req.url === '/webhook/github') {
      recordGatewayHttpRoute('http.webhook-github');
      handleGitHubWebhook(req, res, resolveWebhookPrincipal).catch((err) => {
        console.error(`[webhook/github] error: ${(err as Error).message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal error' }));
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/webhook/jira') {
      recordGatewayHttpRoute('http.webhook-jira');
      handleJiraWebhook(req, res, resolveWebhookPrincipal).catch((err) => {
        console.error(`[webhook/jira] error: ${(err as Error).message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal error' }));
      });
      return;
    }
    // Serve read-only UI bundle manifest and verified static assets for Desktop sync.
    if (isUiBundleRoute(req.url)) {
      recordGatewayHttpRoute('http.ui');
      serveUiBundleRoute(req, res).catch((err: unknown) => {
        console.error(`[static-ui] ui-bundle route failed: ${(err as Error).message}`);
        if (!res.headersSent) {
          res.writeHead(503, {
            'Content-Type': 'application/json',
            'Retry-After': '2',
          });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: 'UI bundle temporarily unavailable' }));
        }
      });
      return;
    }
    // Fall through: serve the built Command Center UI bundle for GET, else 404.
    if (req.method === 'GET' && serveStaticUi(req, res)) {
      recordGatewayHttpRoute('http.ui');
      return;
    }
    res.writeHead(404);
    res.end();
  };

  const requestHandler = (req: IncomingMessage, res: ServerResponse): void =>
    measureGatewayHttpRequest(res, () => handleHttpRequest(req, res));

  // Create HTTP server (health check endpoint) + attach WebSocket server.
  const httpServer = createServer(requestHandler);
  createWebSocketServer(httpServer, gatewayAuthRuntime);

  // Register process-global side effects ONCE — not per server. The optional TLS
  // listener below calls createWebSocketServer a second time, so any duplicate
  // registration there would double every fleet/PTY broadcast and auto-dispatch tick.
  initServerGlobals();

  // Background probes (local fleet slot checks, the decision walk) run in a child process from
  // here on; the pool watcher, the monitor and the startup refresh below already use it.
  backgroundHost.start();

  // Start watching .farm-status.json for changes
  const stateObservation = startFileWatcher();
  setTriagePilotObservationGuard(stateObservation.assertTriagePilotObserved);

  // Local host polling shells out for disk/thermal/memory details. Keep it opt-in
  // because node agents already push metrics and gateway startup should be cheap.
  if (ENABLE_LOCAL_HEALTH_POLL) {
    const localMachine = os.hostname().replace(/\.local$/, '');
    startLocalCollection(localMachine, 30_000, (machine) => {
      broadcastEvent(Events.NODE_HEALTH_UPDATED, { machine, health: getMachineHealth(machine) });
    });
    console.log(`[node-health] local collection started for "${localMachine}" (30s interval)`);
  } else {
    console.log('[node-health] local collection disabled (set FARMSLOT_LOCAL_HEALTH_POLL=1)');
  }

  // Start server-side monitoring
  startMonitor({
    onPublicationGateStall: notifyPublicationGateStall,
    onFleetUpdated(fleet) {
      broadcast({
        type: 'event',
        event: Events.FLEET_UPDATED,
        payload: { fleet },
      });
    },
    onDecisionNew(decision) {
      broadcast({
        type: 'event',
        event: Events.DECISION_NEW,
        payload: { decision },
      });
    },
    onViolation(violation) {
      broadcast({
        type: 'event',
        event: Events.MONITOR_VIOLATION,
        payload: { violation },
      });
      routeEventToObserver(Events.MONITOR_VIOLATION, { violation });
      routeEventToAutoRecovery(Events.MONITOR_VIOLATION, { violation });
    },
  });

  // Start watching TASK.md + SIGNAL.json for active working slots
  onTaskProgress((slotId, progress, role, contextId, runId, parentChecklist) => {
    // Keep fleet.status taskPhase/taskStepProgress tied to the primary slot worker.
    // Role panes publish their own progress via TASK_PROGRESS_UPDATED.
    const slot = getCachedFleet()?.slots.find((candidate) => candidate.slot === slotId);
    const flowPrimaryRole = primaryRoleForFlow(slot?.currentFlowType);
    if (
      progress.structured &&
      runId === slot?.currentRunId &&
      (!contextId || role === 'primary' || role === flowPrimaryRole)
    ) {
      setTaskProgressOverlay(
        slotId,
        progress.structured.currentPhase,
        progress.structured.completedSteps,
        progress.structured.totalSteps,
      );
    }
    broadcast({
      type: 'event',
      event: Events.TASK_PROGRESS_UPDATED,
      // parentChecklist travels only on a child-unit-driven update (ADR-060):
      // the acceptance rule needs it to tell a live child from one whose parent
      // checklist is no longer the active one.
      payload: {
        slotId,
        runId,
        role,
        contextId,
        progress,
        ...(parentChecklist ? { parentChecklist } : {}),
      },
    });
  });
  onWorkerSignal((slotId, runId, signal, role, contextId) => {
    void applyRunningWorkerSignalToContext(slotId, runId, signal, role, contextId, {
      beforeRearm: () => {
        if (runId) suspendPublicationReviewRecoveryForRun(runId);
      },
    })
      .then((rearmedTerminalContext) => {
        if (rearmedTerminalContext && runId) rearmPublicationReviewRecoveryForRun(runId);
        // Adopt the resumed attempt before its engine step reads that context.
        if (ENABLE_ORCHESTRATION && runId && signal.status === 'running') {
          return resumeBlockedRunWhoseWorkerContinued(runId, broadcastEvent);
        }
        return null;
      })
      .catch((error) => {
        console.warn(
          `[worker-signal] failed to apply running signal for ${slotId}: ${(error as Error).message}`,
        );
      });
    broadcast({
      type: 'event',
      event: Events.WORKER_SIGNAL,
      payload: { slotId, runId, role, contextId, signal },
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(PORT, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const boundHttpAddress = httpServer.address();
  if (boundHttpAddress && typeof boundHttpAddress === 'object') {
    setGatewayListenAddress(boundHttpAddress.address, boundHttpAddress.port);
  }
  console.log(`Gateway daemon listening on ws://${host ?? '0.0.0.0'}:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);

  // Optional TLS listener: when a cert+key are configured, serve wss:// (and
  // https health) on a second port so a hosted HTTPS Command Center can reach
  // this local gateway (Chrome 150 blocks ws:// from https origins as mixed
  // content; wss:// is not blocked). No cert configured → ws:// only, unchanged.
  // Best-effort: a TLS misconfiguration must not take down the control plane, so
  // it degrades to ws:// with a teaching log rather than crashing the gateway.
  try {
    const tls = loadGatewayTlsMaterial();
    if (tls) {
      const httpsServer = createHttpsServer({ cert: tls.cert, key: tls.key }, requestHandler);
      createWebSocketServer(httpsServer, gatewayAuthRuntime);
      await new Promise<void>((resolveTls, reject) => {
        httpsServer.once('error', reject);
        httpsServer.listen(tls.port, host, () => {
          httpsServer.off('error', reject);
          resolveTls();
        });
      });
      const boundTlsAddress = httpsServer.address();
      const boundTlsPort =
        boundTlsAddress && typeof boundTlsAddress === 'object' ? boundTlsAddress.port : tls.port;
      setGatewayTlsListenPort(boundTlsPort, extractCertSanEntries(tls.cert));
      console.log(`Gateway TLS listening on wss://${host ?? '0.0.0.0'}:${tls.port}`);
      console.log(`Health check (TLS): https://localhost:${tls.port}/health`);
    } else {
      console.log(
        '[tls] disabled (set FARMSLOT_GATEWAY_TLS_CERT/KEY or run `farmslot certs setup`)',
      );
    }
  } catch (err) {
    console.error(
      `[tls] not started — serving ws:// only. ${(err as Error).message} ` +
        'Fix the TLS config (or run `farmslot certs setup`) and restart the gateway.',
    );
  }

  // Resume improvement analyses interrupted by the restart — the persisted
  // `analyzing` placeholder is the durable job state, so re-run it (bounded
  // by its attempt cap) instead of tombstoning the card. Awaited BEFORE run
  // recovery kicks off so the durable attempt bumps / cap tombstones land
  // ahead of any other recovery mutation; the LLM re-runs themselves are
  // fire-and-forget.
  try {
    const { resumeInterruptedImprovementAnalyses } =
      await import('./methods/run/propose-improvement.js');
    await resumeInterruptedImprovementAnalyses();
  } catch (err) {
    console.error(`[improvement] analysis resume error: ${(err as Error).message}`);
  }
  // Recover active runs after the port is open so slow recovery cannot make the
  // UI's Vite proxy see ECONNREFUSED while the gateway is still booting.
  if (ENABLE_ORCHESTRATION) {
    const runtimeCapabilityRegistry = getRuntimeCapabilityRegistry();
    runtimeCapabilityRegistry.cleanupExpiredWarmProviders().catch((err) => {
      console.error(`[runtime-capability] startup warm cleanup error: ${(err as Error).message}`);
    });
    (async () => {
      try {
        await reconcileRuntimeCapabilityLeases(runtimeCapabilityRegistry);
      } catch (err) {
        // Lease reconciliation is advisory to run recovery, but it must be attempted first so
        // machine parking observes the most accurate provider ownership available.
        console.error(`[runtime-capability] startup reconcile error: ${(err as Error).message}`);
      }
      try {
        await reconcileMachineParking();
      } catch (err) {
        // A malformed park record is isolated from normal active-run recovery. The durable
        // record remains available for status/repair instead of blocking every unrelated run.
        console.error(`[machine-pause] startup reconcile error: ${(err as Error).message}`);
      }
      await recoverActiveRuns();
    })()
      .then(() => scanFailedRunsForAutoRecovery())
      .catch((err) => {
        console.error(`[run-engine] recovery error: ${(err as Error).message}`);
      });
  } else {
    console.log(
      '[run-engine] orchestration disabled (validation stack; FARMSLOT_DISABLE_ORCHESTRATION=1)',
    );
  }
  if (ENABLE_ORCHESTRATION) {
    reconcileStalePrepareLocks().catch((err) => {
      console.error(`[slot.prepare] startup reconcile error: ${(err as Error).message}`);
    });
    startOrphanReconciler();
    startIdleDevServerSweep();
    const workGraphTick = startWorkGraphBackgroundTick();
    stopWorkGraphBackgroundTick = () => workGraphTick.stop();
    const detachedCiWatch = startDetachedCiWatchPoller();
    stopDetachedCiWatch = () => detachedCiWatch.stop();
  }

  // Bootstrap fleet from pool configs if file is missing or cache is empty.
  if (needsBootstrap) {
    const reason = missingFile
      ? 'no .farm-status.json'
      : staleFile
        ? 'cached fleet is stale'
        : dueFile
          ? 'cached fleet is due for its refresh'
          : 'cached fleet is empty';
    console.log(`[startup] ${reason} — running initial fleet refresh`);
    fleetHealthRefresh()
      .then(({ fleet }) => {
        broadcastEvent(Events.FLEET_UPDATED, { fleet });
      })
      .catch((err) => {
        console.error(`[startup] fleet refresh failed: ${(err as Error).message}`);
      });
  }

  // Start watching TASK.md + SIGNAL.json after bind. These are live-data
  // enrichments; they must not block the gateway health endpoint or websocket.
  startWatchingActiveSlots().catch((err) => {
    console.error(`[task-watcher] startup failed: ${(err as Error).message}`);
  });

  if (ENABLE_BRANCH_WATCHERS) {
    // Start watching .git/HEAD for all enabled slots (branch change detection)
    // after bind because some slot git probes can be slow or unavailable.
    onBranchChange(async (slotId, branch) => {
      setBranchOverlay(slotId, branch);
      const fleet = await loadFleetStatus(true);
      broadcastEvent(Events.FLEET_UPDATED, { fleet });
    });
    startBranchWatchers().catch((err) => {
      console.error(`[branch-watcher] startup failed: ${(err as Error).message}`);
    });
  } else {
    console.log('[branch-watcher] disabled (set FARMSLOT_BRANCH_WATCHERS=1)');
  }

  // Optional branch-cache pre-warm. Keep this off by default so starting a gateway
  // is a cheap server operation; dispatch.candidates refreshes branches on demand.
  if (STARTUP_BRANCH_PREWARM) {
    (async () => {
      try {
        const fleet = await loadFleetStatus();
        const freeSlots = fleet.slots.filter(isFreeSlot);
        if (freeSlots.length === 0) return;
        console.log(`[startup] pre-warming branch cache for ${freeSlots.length} free slot(s)`);
        await refreshBranches(freeSlots);
        console.log(`[startup] branch cache warm`);
      } catch (err) {
        // Pre-warm is best-effort — swallow into console.error so a misconfigured
        // pool slot or transient SSH glitch doesn't block startup. PoolConfigError
        // (and other refresh errors) will surface to the operator on the first
        // dispatch.candidates call since refreshBranches re-throws there.
        console.error(`[startup] branch pre-warm failed: ${(err as Error).message}`);
      }
    })();
  } else {
    console.log('[startup] branch cache pre-warm disabled (set FARMSLOT_STARTUP_BRANCH_PREWARM=1)');
  }

  // Pay the LLM model load now, not on the first helper call mid-traffic. Validation stacks and
  // test gateways keep loading it on first use.
  if (ENABLE_ORCHESTRATION && !isGatewayTestProcess(process.env, process.argv)) {
    void warmPiModels();
  }
}

main().catch((err) => {
  console.error('Gateway failed to start:', err);
  process.exit(1);
});
