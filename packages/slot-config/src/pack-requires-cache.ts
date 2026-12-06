import type { RequiresProbe, ToolProbeResult } from './pack-requires.js';

/** Deduplicate identical `(command, args)` tool version probes within one readiness pass. */
export function memoizeRequiresToolProbe(probe: RequiresProbe): RequiresProbe {
  const cache = new Map<string, Promise<ToolProbeResult>>();
  return {
    ...probe,
    toolVersion: (command, args) => {
      const key = JSON.stringify([command, args]);
      let pending = cache.get(key);
      if (!pending) {
        pending = probe.toolVersion(command, args);
        cache.set(key, pending);
      }
      return pending;
    },
  };
}
