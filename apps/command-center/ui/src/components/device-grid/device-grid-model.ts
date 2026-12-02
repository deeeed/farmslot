import type { ResourceStatus, SlotResource, SlotStatus } from '@farmslot/protocol';

export interface DevicePane {
  slotId: string;
  resourceId: string;
}

export interface DeviceGridPaneState {
  panes: readonly DevicePane[];
  streamingKeys: ReadonlySet<string>;
}

export interface DeviceGridStreamCounts {
  total: number;
  streaming: number;
  paused: number;
  totalStreaming: number;
}

const DEFAULT_MAX_ALL_RUNNING_PANES = 8;

export function devicePaneKey(pane: DevicePane): string {
  return `${pane.slotId}:${pane.resourceId}`;
}

export function createDeviceGridPaneState(
  panes: readonly DevicePane[] = [],
  streamingKeys: ReadonlySet<string> = new Set(),
): DeviceGridPaneState {
  const uniquePanes = dedupeDevicePanes(panes);
  const validKeys = new Set(uniquePanes.map(devicePaneKey));
  const filteredStreaming = new Set<string>();
  for (const key of streamingKeys) {
    if (validKeys.has(key)) filteredStreaming.add(key);
  }
  return { panes: uniquePanes, streamingKeys: filteredStreaming };
}

function dedupeDevicePanes(panes: readonly DevicePane[]): DevicePane[] {
  const seen = new Set<string>();
  const result: DevicePane[] = [];
  for (const pane of panes) {
    const key = devicePaneKey(pane);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ slotId: pane.slotId, resourceId: pane.resourceId });
  }
  return result;
}

export function isDevicePaneStreaming(state: DeviceGridPaneState, pane: DevicePane): boolean {
  return state.streamingKeys.has(devicePaneKey(pane));
}

export function addDeviceGridPane(
  state: DeviceGridPaneState,
  pane: DevicePane,
  options: { autoStream?: boolean } = {},
): DeviceGridPaneState {
  const key = devicePaneKey(pane);
  if (state.panes.some((existing) => devicePaneKey(existing) === key)) {
    return state;
  }
  const autoStream = options.autoStream ?? true;
  const nextStreamingKeys = new Set(state.streamingKeys);
  if (autoStream) {
    nextStreamingKeys.add(key);
  }
  return {
    panes: [...state.panes, { slotId: pane.slotId, resourceId: pane.resourceId }],
    streamingKeys: nextStreamingKeys,
  };
}

export function removeDeviceGridPane(
  state: DeviceGridPaneState,
  index: number,
): DeviceGridPaneState {
  if (index < 0 || index >= state.panes.length) return state;
  const removed = state.panes[index];
  const nextPanes = [...state.panes];
  nextPanes.splice(index, 1);
  const nextStreamingKeys = new Set(state.streamingKeys);
  if (removed) {
    nextStreamingKeys.delete(devicePaneKey(removed));
  }
  return {
    panes: nextPanes,
    streamingKeys: nextStreamingKeys,
  };
}

export function openAllRunningDeviceGridPanes(
  state: DeviceGridPaneState,
  runningPanes: readonly DevicePane[],
  visibleLimit?: number,
  maxPanes = DEFAULT_MAX_ALL_RUNNING_PANES,
): DeviceGridPaneState {
  const limit = Math.max(0, maxPanes);
  const dedupedRunning = dedupeDevicePanes(runningPanes);
  const runningKeys = new Set(dedupedRunning.map(devicePaneKey));
  const visibleBefore =
    visibleLimit === undefined ? state.panes : state.panes.slice(0, Math.max(0, visibleLimit));
  const visibleBeforeKeys = new Set(visibleBefore.map(devicePaneKey));
  const preservedOpen = state.panes.filter((pane) => runningKeys.has(devicePaneKey(pane)));
  const preservedKeys = new Set(preservedOpen.map(devicePaneKey));
  const newlyOpened = dedupedRunning.filter((pane) => !preservedKeys.has(devicePaneKey(pane)));
  const nextPanes = [...preservedOpen, ...newlyOpened].slice(0, limit);
  const nextStreamingKeys = new Set<string>();
  for (const pane of nextPanes) {
    const key = devicePaneKey(pane);
    if (visibleBeforeKeys.has(key) && state.streamingKeys.has(key)) {
      nextStreamingKeys.add(key);
    }
  }
  return {
    panes: nextPanes,
    streamingKeys: nextStreamingKeys,
  };
}

export function getPausedDevicePaneKeys(state: DeviceGridPaneState): string[] {
  return state.panes.map(devicePaneKey).filter((key) => !state.streamingKeys.has(key));
}

export function reconcileDeviceGridPanesFromUrl(
  state: DeviceGridPaneState,
  urlPanes: readonly DevicePane[],
  urlPausedKeys?: readonly string[],
): DeviceGridPaneState {
  const nextPanes = dedupeDevicePanes(urlPanes);
  if (urlPausedKeys !== undefined) {
    const pausedSet = new Set(urlPausedKeys);
    const nextStreamingKeys = new Set<string>();
    for (const pane of nextPanes) {
      const key = devicePaneKey(pane);
      if (!pausedSet.has(key)) {
        nextStreamingKeys.add(key);
      }
    }
    return {
      panes: nextPanes,
      streamingKeys: nextStreamingKeys,
    };
  }
  const previousKeys = new Set(state.panes.map(devicePaneKey));
  const nextStreamingKeys = new Set<string>();
  for (const pane of nextPanes) {
    const key = devicePaneKey(pane);
    if (previousKeys.has(key)) {
      if (state.streamingKeys.has(key)) nextStreamingKeys.add(key);
    } else {
      nextStreamingKeys.add(key);
    }
  }
  return {
    panes: nextPanes,
    streamingKeys: nextStreamingKeys,
  };
}

export function setDeviceGridPaneStreaming(
  state: DeviceGridPaneState,
  pane: DevicePane,
  streaming: boolean,
): DeviceGridPaneState {
  const key = devicePaneKey(pane);
  if (!state.panes.some((existing) => devicePaneKey(existing) === key)) {
    return state;
  }
  const currentlyStreaming = state.streamingKeys.has(key);
  if (currentlyStreaming === streaming) return state;
  const nextStreamingKeys = new Set(state.streamingKeys);
  if (streaming) {
    nextStreamingKeys.add(key);
  } else {
    nextStreamingKeys.delete(key);
  }
  return {
    panes: state.panes,
    streamingKeys: nextStreamingKeys,
  };
}

export function streamAllDeviceGridPanes(
  state: DeviceGridPaneState,
  visibleLimit?: number,
): DeviceGridPaneState {
  const targets =
    visibleLimit === undefined ? state.panes : state.panes.slice(0, Math.max(0, visibleLimit));
  const nextStreamingKeys = new Set(state.streamingKeys);
  let changed = false;
  for (const pane of targets) {
    const key = devicePaneKey(pane);
    if (!nextStreamingKeys.has(key)) {
      nextStreamingKeys.add(key);
      changed = true;
    }
  }
  if (!changed) return state;
  return {
    panes: state.panes,
    streamingKeys: nextStreamingKeys,
  };
}

export function pauseAllDeviceGridPanes(state: DeviceGridPaneState): DeviceGridPaneState {
  if (state.streamingKeys.size === 0) return state;
  return {
    panes: state.panes,
    streamingKeys: new Set(),
  };
}

export function getDeviceGridStreamCounts(
  state: DeviceGridPaneState,
  visibleLimit?: number,
): DeviceGridStreamCounts {
  const visible =
    visibleLimit === undefined ? state.panes : state.panes.slice(0, Math.max(0, visibleLimit));
  let streaming = 0;
  for (const pane of visible) {
    if (state.streamingKeys.has(devicePaneKey(pane))) {
      streaming++;
    }
  }
  let totalStreaming = 0;
  for (const pane of state.panes) {
    if (state.streamingKeys.has(devicePaneKey(pane))) {
      totalStreaming++;
    }
  }
  return {
    total: visible.length,
    streaming,
    paused: visible.length - streaming,
    totalStreaming,
  };
}

function healthStatus(value: string | undefined): ResourceStatus {
  if (!value || value === '-') return 'unknown';
  if (/FAIL/i.test(value)) return 'error';
  if (/OFF/i.test(value)) return 'stopped';
  if (/OK/i.test(value)) return 'running';
  return 'unknown';
}

export function isDeviceGridResourceApplicable(slot: SlotStatus, resource: SlotResource): boolean {
  const platform = resource.definition.platform;
  if (!platform) return true;
  if (resource.definition.type !== 'device' && resource.definition.type !== 'browser') return true;
  return platform === slot.platform;
}

export function resolveDeviceGridResourceStatus(
  slot: SlotStatus,
  resource: SlotResource,
): ResourceStatus {
  if (!isDeviceGridResourceApplicable(slot, resource)) return 'stopped';

  if (resource.status !== 'unknown') return resource.status;

  const inferred = (() => {
    switch (resource.definition.type) {
      case 'device':
        return healthStatus(slot.health.device);
      case 'browser':
        return resource.status;
      case 'dev-server':
        return healthStatus(slot.health.devserver);
      default:
        return 'unknown' as const;
    }
  })();

  return inferred === 'unknown' ? resource.status : inferred;
}

export function isDeviceGridResourceLive(status: ResourceStatus): boolean {
  return status === 'running' || status === 'stale';
}
