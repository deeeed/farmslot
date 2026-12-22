import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBuildProvenance } from '@farmslot/agent-runtime/build-provenance';
import { RUNTIME_VERSION } from '@farmslot/agent-runtime/version';
import {
  type BuildAncestry,
  classifyNodeFreshness,
  describeBuild,
  type GatewayBuildFacts,
  nodeDeployCommand,
  nodesListGateway,
  type NodesListResult,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { GatewayClient } from '../gateway-client.js';
import { resolveGatewayTarget } from '../gateway-profiles.js';

import type { DoctorCheck, DoctorSection } from './doctor.js';
import { localDeployMachine } from './init.js';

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

/** The install root of this CLI: a source checkout, or the snapshot deploy-node.sh installed. */
const CLI_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export interface LocalCliBuild extends GatewayBuildFacts {
  /** Set when the CLI runs from a git checkout, which a CLI deploy does not update. */
  checkout?: string;
}

/** The build of the CLI installed at `root`. A snapshot's `builtAt` is when it was installed. */
export function localCliBuild(root = CLI_ROOT): LocalCliBuild {
  const releases = { protocolVersion: PROTOCOL_VERSION, runtimeVersion: RUNTIME_VERSION };
  const deployed = join(root, 'DEPLOYED-REVISION.json');
  if (existsSync(deployed)) {
    const { sha } = JSON.parse(readFileSync(deployed, 'utf8')) as { sha?: string };
    return { ...releases, buildSha: sha, builtAt: statSync(deployed).mtime.toISOString() };
  }
  if (!existsSync(join(root, '.git'))) return releases;
  return {
    ...releases,
    ...readBuildProvenance(new URL('../../package.json', import.meta.url).href),
    checkout: root,
  };
}

/** How the CLI's commit relates to a peer's, from the first of `repos` whose history has both. */
function cliAncestry(cliSha: string, peerSha: string, repos: readonly string[]): BuildAncestry {
  for (const repo of repos) {
    const isAncestor = (older: string, newer: string) =>
      spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', older, newer], {
        stdio: 'ignore',
        timeout: 5_000,
      }).status;
    const older = isAncestor(cliSha, peerSha);
    if (older === 0) return 'ancestor';
    const newer = older === 1 ? isAncestor(peerSha, cliSha) : undefined;
    if (newer === 0) return 'descendant';
    if (newer === 1) return 'diverged';
  }
  return 'unknown';
}

/**
 * This CLI against the gateway and against this machine's node, each on its own: a deploy can move
 * either one alone. Without a history holding both commits the order is unknown; a snapshot that
 * was installed before a differing peer was built is then reported as exactly that.
 */
export function cliRevisionChecks(
  result: NodesListResult,
  cli: LocalCliBuild,
  machine: string,
  repos: readonly string[],
  now = Date.now(),
): DoctorCheck[] {
  const node = result.nodes.find((entry) => entry.machine === machine);
  const peers: [string, GatewayBuildFacts][] = [['gateway', nodesListGateway(result)]];
  if (node) peers.push([`node ${machine}`, node]);
  const describe = (facts: GatewayBuildFacts) =>
    `${describeBuild(facts, now) ?? 'unknown build'}, protocol ${facts.protocolVersion ?? '?'}, runtime ${facts.runtimeVersion ?? '?'}`;
  return peers.map(([peerName, peer]) => {
    let ancestry: BuildAncestry | undefined;
    const compared = classifyNodeFreshness({
      node: cli,
      gateway: peer,
      ancestry: (cliSha, peerSha) => (ancestry = cliAncestry(cliSha, peerSha, repos)),
    });
    // A node on a diverged build should be redeployed; for the CLI it says nothing about age.
    const freshness = ancestry === 'diverged' ? ancestry : compared.freshness;
    const installedEarlier =
      freshness === 'unknown' &&
      !cli.checkout &&
      cli.buildSha !== undefined &&
      peer.buildSha !== undefined &&
      cli.buildSha !== peer.buildSha &&
      Date.parse(cli.builtAt ?? '') < Date.parse(peer.builtAt ?? '');
    const name = `farmslot CLI and ${peerName}`;
    const builds = `CLI ${describe(cli)}; ${peerName} ${describe(peer)}`;
    if (freshness !== 'behind' && !installedEarlier)
      return { name, ok: true, detail: `CLI ${freshness} · ${builds}` };
    return {
      name,
      ok: true,
      warn: true,
      detail: installedEarlier
        ? `the CLI is another build, installed before the ${peerName} was built (${builds})`
        : `the CLI is behind the ${peerName} (${builds})`,
      hint: cli.checkout
        ? `update the checkout this CLI runs from: ${cli.checkout}`
        : `run: ${nodeDeployCommand(machine)} --cli-only`,
    };
  });
}

/** The CLI section for a doctor that reports something else too: a failed read is only a note. */
export async function readCliRevisionSection(client: GatewayClient): Promise<DoctorSection> {
  let result: NodesListResult;
  try {
    result = await listNodesWithin(client);
  } catch {
    // The caller's own report stands without this advisory check, which says it was not made.
    const detail = 'not compared: the gateway did not answer nodes.list';
    return { title: 'Farmslot CLI', checks: [{ name: 'farmslot CLI', ok: true, detail }] };
  }
  return cliRevisionSection(result);
}

/** Advisory: an outdated CLI warns and never fails the doctor. */
export function cliRevisionSection(result: NodesListResult): DoctorSection {
  const repos = [CLI_ROOT, process.cwd()];
  return {
    title: 'Farmslot CLI',
    checks: cliRevisionChecks(result, localCliBuild(), localDeployMachine(), repos),
  };
}

/**
 * `nodes.list` within a wall-clock deadline that covers the connect too, credential renewal
 * included: gateway events cannot keep a stalled step open. The renewal request runs on its own
 * unauthenticated socket, which gets no broadcasts, so its inactivity timeout ends it.
 */
export async function listNodesWithin(
  client: GatewayClient,
  timeoutMs = NODE_FRESHNESS_TIMEOUT_MS,
): Promise<NodesListResult> {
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
 * Node builds and this CLI against the gateway the CLI targets, read through `nodes.list`. Empty (skipped)
 * under FARMSLOT_MINIMAL, without a resolvable gateway, or when it does not answer in time.
 */
export async function nodeFreshnessSections(
  env: NodeJS.ProcessEnv,
  timeoutMs = NODE_FRESHNESS_TIMEOUT_MS,
): Promise<DoctorSection[]> {
  if (env.FARMSLOT_MINIMAL) return [];
  let result: NodesListResult;
  try {
    const { url, credential } = resolveGatewayTarget({}, env);
    result = await listNodesWithin(
      new GatewayClient({ url, timeout: timeoutMs, credential }),
      timeoutMs,
    );
  } catch {
    // Offline, unauthenticated or misconfigured: the Gateways section already reports why.
    return [];
  }
  const checks = nodeFreshnessChecks(result);
  return [...(checks.length ? [{ title: 'Node builds', checks }] : []), cliRevisionSection(result)];
}
