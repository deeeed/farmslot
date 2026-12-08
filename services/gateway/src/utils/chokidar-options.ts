import { type ChokidarOptions, type FSWatcher, watch } from 'chokidar';

export type { FSWatcher };

/**
 * Polling interval used on macOS for ephemeral gateway file/directory watchers.
 * Small enough to stay well below task/signal debounce windows while avoiding
 * native libuv FSEvents teardown deadlocks.
 */
export const DARWIN_CHOKIDAR_POLL_INTERVAL_MS = 100;

/**
 * Build chokidar options safe for ephemeral gateway watchers.
 *
 * On macOS (Node 24 / libuv), tearing down Chokidar v4's native `fs.watch`
 * (FSEvents) handles during run completion can permanently deadlock the event
 * loop in `uv__fsevents_close -> uv_sem_wait`. Gateway ephemeral watchers only
 * observe bounded control files or `depth: 0` directories, so defaulting to
 * stat-polling on darwin eliminates FSEvents handle teardown at negligible cost.
 */
export function gatewayChokidarOptions(
  options: ChokidarOptions = {},
  platform: NodeJS.Platform = process.platform,
): ChokidarOptions {
  if (platform !== 'darwin' || options.usePolling !== undefined) {
    return options;
  }
  return {
    ...options,
    usePolling: true,
    interval: options.interval ?? DARWIN_CHOKIDAR_POLL_INTERVAL_MS,
  };
}

/** Watch one or more bounded gateway paths with darwin-safe Chokidar defaults. */
export function watchGatewayPath(
  paths: string | readonly string[],
  options: ChokidarOptions = {},
): FSWatcher {
  return watch(paths as string | string[], gatewayChokidarOptions(options));
}
