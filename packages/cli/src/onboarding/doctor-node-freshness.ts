import {
  describeBuild,
  nodeDeployCommand,
  nodesListGateway,
  type NodesListResult,
} from '@farmslot/protocol';

import { GatewayClient } from '../gateway-client.js';
import { resolveGatewayTarget } from '../gateway-profiles.js';

import type { DoctorCheck, DoctorSection } from './doctor.js';

/** Bounded so an unreachable gateway costs the doctor at most this long. */
export const NODE_FRESHNESS_TIMEOUT_MS = 3_000;

/** One check per node: WARN for behind (or a pending host refresh), FAIL for incompatible. */
export function nodeFreshnessChecks(result: NodesListResult, now = Date.now()): DoctorCheck[] {
  const gatewayBuild = describeBuild(nodesListGateway(result), now);
  return result.nodes.map((node): DoctorCheck => {
    const build = describeBuild(node, now) ?? 'unknown build';
    const name = `node ${node.machine}`;
    const hint = `run: ${nodeDeployCommand(node.machine)}`;
    if (node.freshness === 'incompatible' || node.versionMatch === false)
      return {
        name,
        ok: false,
        detail: `incompatible: ${node.compatibilityReason ?? node.freshnessReason ?? 'below a supported minimum'}`,
        hint,
      };
    if (node.freshness === 'behind')
      return {
        name,
        ok: true,
        warn: true,
        detail: `behind the gateway: ${node.freshnessReason ?? build} (gateway ${gatewayBuild ?? 'unknown build'})`,
        hint,
      };
    if (node.nativeHostSkew)
      return {
        name,
        ok: true,
        warn: true,
        detail: `native host refresh pending (runtime ${node.nativeHostRuntimeVersion ?? 'older'}); it refreshes when its sessions go idle`,
      };
    return { name, ok: true, detail: `${node.freshness ?? 'compatible'} · ${build}` };
  });
}

/**
 * `nodes.list` within a wall-clock deadline that covers the connect too, credential renewal
 * included: gateway events cannot keep a stalled step open. The renewal request runs on its own
 * unauthenticated socket, which gets no broadcasts, so its inactivity timeout ends it.
 */
async function listNodesWithin(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<NodesListResult> {
  const target = resolveGatewayTarget({}, env);
  const client = new GatewayClient({
    url: target.url,
    timeout: timeoutMs,
    credential: target.credential,
  });
  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadline.abort(new Error('nodes.list timed out'));
      reject(deadline.signal.reason);
    }, timeoutMs);
  });
  const connecting = client.connect(deadline.signal);
  try {
    const connection = await Promise.race([connecting, expired]);
    return await Promise.race([connection.call<NodesListResult>('nodes.list'), expired]);
  } finally {
    clearTimeout(timer);
    // Closed once open, even when it opens after the deadline; a failed connect has nothing open.
    connecting.then(
      (connection) => connection.close(),
      () => undefined,
    );
  }
}

/**
 * Node builds against the gateway the CLI targets, read through `nodes.list`. Empty (skipped)
 * under FARMSLOT_MINIMAL, without a resolvable gateway, or when it does not answer in time.
 */
export async function nodeFreshnessSections(
  env: NodeJS.ProcessEnv,
  timeoutMs = NODE_FRESHNESS_TIMEOUT_MS,
): Promise<DoctorSection[]> {
  if (env.FARMSLOT_MINIMAL) return [];
  let result: NodesListResult;
  try {
    result = await listNodesWithin(env, timeoutMs);
  } catch {
    // Offline, unauthenticated or misconfigured: the Gateways section already reports why.
    return [];
  }
  const checks = nodeFreshnessChecks(result);
  return checks.length ? [{ title: 'Node builds', checks }] : [];
}
