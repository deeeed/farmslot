import type { FleetStatus, PendingDecision, RunGetResult, RunListRow } from '@farmslot/protocol';
import { canActOn, resourceQuery } from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../store/connection';
import { useDecisionStore } from '../store/decisions';
import { useFleetStore } from '../store/fleet';
import { useRunStore } from '../store/runs';

import {
  nativeDecisionsQuery,
  nativeFleetQuery,
  NativeRunCollections,
  nativeRunListVersionLists,
} from './gateway-run-sync';
import { notifyDecision } from './notifications';
import {
  getResourceCache,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from './resource-cache';
import { sharedLifetime } from './shared-lifetime';

const EMPTY_RUNS: RunListRow[] = [];
const EMPTY_DECISIONS: PendingDecision[] = [];

function sameRows<T>(previous: readonly T[], next: readonly T[]): boolean {
  return previous.length === next.length && previous.every((row, index) => row === next[index]);
}

const collections = new NativeRunCollections({
  onFleet(observation) {
    const previous = useFleetStore.getState();
    const fleet = observation.data?.fleet ?? null;
    const loading = observation.status === 'loading';
    if (
      previous.observation === observation &&
      previous.fleet === fleet &&
      previous.loading === loading
    )
      return;
    useFleetStore.setState({ observation, fleet, loading });
  },
  onRuns(snapshot) {
    const previous = useRunStore.getState();
    const nextRuns: RunListRow[] = snapshot.runs.data?.runs ?? EMPTY_RUNS;
    const runs = sameRows(previous.runs, nextRuns) ? previous.runs : nextRuns;
    const activeLoading = snapshot.active.status === 'loading';
    const historyLoading = snapshot.history?.status === 'loading';
    const historyLoaded = Boolean(snapshot.history && snapshot.history.status !== 'loading');
    if (
      previous.observation === snapshot.runs &&
      previous.runs === runs &&
      previous.activeLoading === activeLoading &&
      previous.historyLoading === historyLoading &&
      previous.historyLoaded === historyLoaded
    )
      return;
    useRunStore.setState({
      observation: snapshot.runs,
      runs,
      activeLoading,
      historyLoading,
      historyLoaded,
    });
  },
  onDecisions(observation) {
    const previous = useDecisionStore.getState();
    const nextDecisions = observation.data?.decisions ?? EMPTY_DECISIONS;
    const decisions = sameRows(previous.decisions, nextDecisions)
      ? previous.decisions
      : nextDecisions;
    if (previous.observation === observation && previous.decisions === decisions) return;
    useDecisionStore.setState({ observation, decisions });
    if (
      previous.observation.data &&
      canActOn(observation, true) &&
      useConnectionStore.getState().status === 'connected'
    ) {
      const ids = new Set(previous.observation.data.decisions.map(({ id }) => id));
      for (const decision of nextDecisions)
        if (!ids.has(decision.id)) {
          void notifyDecision(decision).catch((error: unknown) => {
            useConnectionStore.setState({
              lastSyncError: `Decision notification failed: ${error instanceof Error ? error.message : String(error)}`,
            });
          });
        }
    }
  },
});

interface BindConnectionSnapshot {
  client: unknown;
  status: unknown;
  signedOut: unknown;
  gatewayUrl: unknown;
  activeProfileId: unknown;
  workspaceAccess: unknown;
  authorityEpoch: unknown;
  capabilities: unknown;
}

let lastBindSnapshot: BindConnectionSnapshot | undefined;

function readBindSnapshot(): BindConnectionSnapshot {
  const state = useConnectionStore.getState();
  return {
    client: state.client,
    status: state.status,
    signedOut: state.signedOut,
    gatewayUrl: state.gatewayUrl,
    activeProfileId: state.activeProfileId,
    workspaceAccess: state.workspaceAccess,
    authorityEpoch: state.authorityEpoch,
    capabilities: state.client?.authenticatedConnection?.capabilities,
  };
}

function sameBindSnapshot(
  a: BindConnectionSnapshot | undefined,
  b: BindConnectionSnapshot,
): boolean {
  return (
    a !== undefined &&
    a.client === b.client &&
    a.status === b.status &&
    a.signedOut === b.signedOut &&
    a.gatewayUrl === b.gatewayUrl &&
    a.activeProfileId === b.activeProfileId &&
    a.workspaceAccess === b.workspaceAccess &&
    a.authorityEpoch === b.authorityEpoch &&
    a.capabilities === b.capabilities
  );
}

function bind(): void {
  const state = useConnectionStore.getState();
  lastBindSnapshot = readBindSnapshot();
  const farm =
    getResourceWorkspaceAccess() === 'farm' ||
    (state.status === 'connected' && state.workspaceAccess === 'farm');
  collections.bind(
    farm && !state.signedOut ? getResourceCache() : undefined,
    getResourceWorkspaceKey(),
    nativeRunListVersionLists(
      state.client?.authenticatedConnection?.capabilities,
      state.status === 'connected',
    ),
  );
}

function onConnectionChange(): void {
  const next = readBindSnapshot();
  if (sameBindSnapshot(lastBindSnapshot, next)) return;
  bind();
}

/** Each mounted app root holds the collections; they stop only after the last root releases them. */
export const initializeNativeRunCollections = sharedLifetime(() => {
  const stopCache = subscribeResourceCache(bind);
  const stopConnection = useConnectionStore.subscribe(onConnectionChange);
  bind();
  return () => {
    stopCache();
    stopConnection();
    lastBindSnapshot = undefined;
    collections.dispose();
  };
});

export const openNativeRunHistory = () => collections.openHistory();
export const nativeRunHistoryLimit = () => collections.historyLimit();
export const nativeRunHistoryObservation = () => collections.historyObservation();
export const retryNativeDecisions = () => collections.retryDecisions();
export const retryNativeRuns = () => collections.retryRuns();

export function assertNativeFleetReady(): FleetStatus {
  const state = useConnectionStore.getState();
  const observed = getResourceCache()?.read(nativeFleetQuery);
  if (
    state.status !== 'connected' ||
    state.client?.connectionState !== 'connected' ||
    getResourceWorkspaceAccess() !== 'farm' ||
    !observed ||
    !canActOn(observed, true) ||
    !observed.data ||
    observed.data.fleet.stale
  )
    throw new Error('Wait for a current fleet read before acting.');
  return observed.data.fleet;
}

export function assertNativeDecisionReady(decisionId: string): void {
  const state = useConnectionStore.getState();
  const observed = getResourceCache()?.read(nativeDecisionsQuery);
  if (
    state.status !== 'connected' ||
    state.client?.connectionState !== 'connected' ||
    state.workspaceAccess !== 'farm' ||
    observed?.status !== 'ready' ||
    !observed.data?.decisions.some(({ id }) => id === decisionId)
  )
    throw new Error('Wait for current decisions before acting.');
}

export function assertNativeRunReady(
  runId: string,
  expected?: RunGetResult['run'],
): RunGetResult['run'] {
  const cache = getResourceCache();
  const state = useConnectionStore.getState();
  const observed = cache?.read(resourceQuery<RunGetResult>('run.get', { runId }));
  if (
    state.client?.connectionState !== 'connected' ||
    getResourceWorkspaceAccess() !== 'farm' ||
    !observed ||
    !canActOn(observed, true) ||
    observed.data?.run.id !== runId
  )
    throw new Error('Wait for the current run before acting.');
  if (expected && observed.data.run !== expected)
    throw new Error('The run changed. Review it again before acting.');
  return observed.data.run;
}
