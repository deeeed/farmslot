import type { ReactiveControllerHost } from 'lit';

import {
  type FleetPRRepairWorktreeHost,
  Methods,
  projectFleetPRRepairWorktrees,
  type PRWatchListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ResourceQueryController } from '../shared/resource-query-controller.js';

const PR_WATCH_FLEET_QUERY = resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST);
const NO_HOSTS: ReadonlyMap<string, FleetPRRepairWorktreeHost> = new Map();

/**
 * Host-card repair worktrees for #fleet. Observes the shared `prWatch.list`
 * cache (kept current by `prWatch.updated`) only while machine grouping can
 * render strips, and projects it once per monitor list.
 */
export class FleetRepairWorktreeSource {
  private readonly query: ResourceQueryController<PRWatchListResult>;
  private memo?: {
    monitors: PRWatchListResult['monitors'];
    hosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>;
  };

  constructor(host: ReactiveControllerHost) {
    this.query = new ResourceQueryController<PRWatchListResult>(host);
  }

  observe(enabled: boolean): void {
    this.query.setQuery(enabled ? PR_WATCH_FLEET_QUERY : undefined);
  }

  get hosts(): ReadonlyMap<string, FleetPRRepairWorktreeHost> {
    const monitors = this.query.belongsToWorkspace ? this.query.state.data?.monitors : undefined;
    if (!monitors?.length) return NO_HOSTS;
    if (this.memo?.monitors !== monitors)
      this.memo = { monitors, hosts: projectFleetPRRepairWorktrees(monitors) };
    return this.memo.hosts;
  }
}
