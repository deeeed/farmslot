// Automatic slot upkeep: a project's `auto_recycle` settings and their defaults.

/** `auto_recycle` in project.json. */
export interface ProjectAutoRecycleConfig {
  /** Recycle idle slots whose health checks keep failing. Default false. */
  enabled?: boolean;
  /** Minutes between health scans. Default 5. */
  interval_min?: number;
  /** Failed scans in a row before a recycle. Default 2. */
  max_failures?: number;
  /**
   * Hours a cancelled run keeps its slot for replay before a hold with no unmerged work is
   * released. Default 24; 0 keeps every such hold until it is released or needed.
   */
  cancelled_hold_hours?: number;
  /** Periodic refresh of clean idle slots to the default branch. */
  refresh?: {
    /** Default false. */
    enabled?: boolean;
    /** Minutes between refreshes. Default 60, at least 5. */
    interval_min?: number;
  };
}

export const DEFAULT_CANCELLED_HOLD_HOURS = 24;
export const DEFAULT_IDLE_REFRESH_INTERVAL_MIN = 60;
export const MIN_IDLE_REFRESH_INTERVAL_MIN = 5;

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** How long a cancelled run's hold may stand, or null when it never expires. */
export function cancelledHoldLimitMs(config: ProjectAutoRecycleConfig | undefined): number | null {
  const hours = finite(config?.cancelled_hold_hours) ?? DEFAULT_CANCELLED_HOLD_HOURS;
  return hours > 0 ? hours * 3_600_000 : null;
}

/** The idle refresh interval, or null unless the project opted in with `enabled: true`. */
export function idleRefreshIntervalMs(config: ProjectAutoRecycleConfig | undefined): number | null {
  if (config?.refresh?.enabled !== true) return null;
  const minutes = finite(config.refresh.interval_min) ?? DEFAULT_IDLE_REFRESH_INTERVAL_MIN;
  return Math.max(MIN_IDLE_REFRESH_INTERVAL_MIN, minutes) * 60_000;
}
