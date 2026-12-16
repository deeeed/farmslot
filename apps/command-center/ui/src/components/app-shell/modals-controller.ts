import {
  type GatewayStatusResult,
  type GatewayUpdateStatus,
  Methods,
  type NodesListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import {
  COMMAND_CENTER_APP_VERSION,
  COMMAND_CENTER_BUILD_SHA,
  isVersionNewer,
} from '../../build-info.js';
import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { isDevRouteHash } from '../../utils/app-shell-routing.js';
import {
  readWhatsNewSeenVersion,
  writeDismissedUpdateSha,
  writeWhatsNewSeenVersion,
} from '../../utils/app-shell-storage.js';
import { publishUpdateNotice, updateNoticeKey } from '../../utils/notification-tray.js';
import { safeLsGet, safeLsSet } from '../../utils/storage.js';

import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

export function resolveReleaseState(update: GatewayUpdateStatus | null | undefined): string {
  if (!update) return 'unknown';
  if (update.error) return 'unknown';
  if (update.commitsAhead > 0) return 'UNSTABLE local ahead';
  if (update.branch !== 'main') return `UNSTABLE ${update.branch}`;
  if (update.updateAvailable) return `dev main (${update.commitsBehind} behind)`;
  return 'dev main';
}

export function updateFreshnessLabel(update: GatewayUpdateStatus | null | undefined): string {
  if (!update) return 'checking…';
  if (update.updateAvailable) {
    return `${update.commitsBehind} commit(s) behind origin/${update.branch}`;
  }
  if (update.commitsAhead > 0) {
    return `${update.commitsAhead} commit(s) ahead of origin/${update.branch}`;
  }
  return update.lastChecked
    ? `up to date (${new Date(update.lastChecked).toLocaleTimeString()})`
    : 'up to date';
}

const WHATS_NEW_SEEN_BUILD_KEY = 'farmslot:whats-new-seen-build';

/** The UI build the operator last acknowledged: the `oldSha` of a reload's `oldSha..newSha` delta. */
export function readWhatsNewSeenBuild(): string {
  return safeLsGet(WHATS_NEW_SEEN_BUILD_KEY) ?? '';
}

declare const __FARMSLOT_RELEASE_NOTE_COUNT__: number;

function buildAdvanced(seenBuild: string): boolean {
  return Boolean(seenBuild && COMMAND_CENTER_BUILD_SHA && seenBuild !== COMMAND_CENTER_BUILD_SHA);
}

/** Whether What's new has anything to render: release notes or a build-to-build delta. */
export function whatsNewHasContent(): boolean {
  const notes =
    typeof __FARMSLOT_RELEASE_NOTE_COUNT__ !== 'undefined' ? __FARMSLOT_RELEASE_NOTE_COUNT__ : 0;
  return notes > 0 || buildAdvanced(readWhatsNewSeenBuild());
}

export function maybeOpenWhatsNew(host: Pick<AppShellHost, 'whatsNewOpen'>, force = false): void {
  // Dev harness routes must stay unobstructed for recipe/CDP proof screenshots.
  if (!force && isDevRouteHash()) return;
  const seenBuild = readWhatsNewSeenBuild();
  // First boot records the loaded build so the next build reload can show its delta.
  if (!seenBuild) safeLsSet(WHATS_NEW_SEEN_BUILD_KEY, COMMAND_CENTER_BUILD_SHA);
  // An open modal with nothing to render would still swallow Escape.
  if (!whatsNewHasContent()) return;
  if (
    force ||
    buildAdvanced(seenBuild) ||
    isVersionNewer(COMMAND_CENTER_APP_VERSION, readWhatsNewSeenVersion())
  )
    host.whatsNewOpen = true;
}

export function dismissWhatsNew(host: Pick<AppShellHost, 'whatsNewOpen'>): void {
  writeWhatsNewSeenVersion(COMMAND_CENTER_APP_VERSION);
  safeLsSet(WHATS_NEW_SEEN_BUILD_KEY, COMMAND_CENTER_BUILD_SHA);
  host.whatsNewOpen = false;
}

export function dismissUpdateBanner(host: AppShellHost): void {
  const status = host.updateStatus;
  const sha = status ? updateNoticeKey(status) : null;
  if (sha) {
    host.updateDismissedSha = sha;
    writeDismissedUpdateSha(sha);
    publishUpdateNotice(getResourceWorkspaceKey(), status, sha);
  } else {
    // No remote SHA to key dismissal on — hide for this session only.
    host.updateStatus = null;
  }
}

export function openVersionDetails(host: AppShellHost): void {
  host.versionDetailsOpen = true;
  host.versionDetailsError = '';
  void shellLazyPanels.load('version-details');
  host.nodeQuery.setQuery(resourceQuery<NodesListResult>(Methods.NODES_LIST));
}

export async function recheckUpdateSource(host: AppShellHost): Promise<void> {
  if (
    gateway.workspaceAccess !== 'farm' ||
    gateway.connectionState !== 'connected' ||
    host.versionDetailsLoading
  ) {
    return;
  }
  const owner = getResourceWorkspaceKey();
  const connection = gateway.resourceConnectionId;
  host.versionDetailsLoading = true;
  host.versionDetailsError = '';
  try {
    // Explicit remote recheck. Its source notification owns the canonical result.
    await gateway.request<GatewayStatusResult>(Methods.GATEWAY_STATUS, { refresh: true }, 30_000);
  } catch (err) {
    if (owner === getResourceWorkspaceKey() && connection === gateway.resourceConnectionId) {
      host.versionDetailsError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    host.versionDetailsLoading = false;
  }
}

export async function retryVersionReadErrors(host: AppShellHost): Promise<void> {
  if (gateway.connectionState !== 'connected') return;
  await Promise.all(
    [host.updateQuery, host.nodeQuery]
      .filter((query) => query.state.error)
      .map((query) => query.retry()),
  );
}

export async function copyVersionDiagnostics(host: AppShellHost): Promise<void> {
  const diagnostics = {
    commandCenter: {
      version: COMMAND_CENTER_APP_VERSION,
    },
    gateway: {
      url: gateway.gatewayUrl,
      status: host.versionDetailsStatus,
    },
    nodes: host.versionDetailsNodes,
    capturedAt: new Date().toISOString(),
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2));
    host.versionDetailsCopied = true;
    host.versionDetailsError = '';
  } catch (error) {
    host.versionDetailsError = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
