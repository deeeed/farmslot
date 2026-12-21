import { compareReleases, type PeerVersionDeclaration } from './peer-versions.js';

/**
 * How a node's build relates to the gateway's. `versionMatch` keeps answering the breaking-floor
 * question; freshness adds whether a compatible node runs older or newer code than the gateway.
 */
export type NodeFreshness = 'current' | 'behind' | 'ahead' | 'incompatible' | 'unknown';

/** Where a running build came from: dist/.build-meta.json, or the checkout HEAD under tsx. */
export interface NodeBuildProvenance {
  /** Git commit the build was made from. */
  buildSha?: string;
  /** ISO time the build was made (the commit time when running from source). */
  builtAt?: string;
  /** Content hash of the loaded @farmslot/agent-runtime code (the identity native hosts record). */
  runtimeBuild?: string;
}

/** How the node's build SHA relates to the gateway's in the gateway's checkout. */
export type BuildAncestry = 'ancestor' | 'descendant' | 'diverged' | 'unknown';

export interface NodeFreshnessInput {
  versionMatch?: boolean;
  /** Which side is below which minimum, when `versionMatch` is false. */
  compatibilityReason?: string;
  node: PeerVersionDeclaration & NodeBuildProvenance;
  gateway: PeerVersionDeclaration & NodeBuildProvenance;
  /** Read only for differing SHAs under the same releases; must answer from a cache. */
  ancestry?: (nodeSha: string, gatewaySha: string) => BuildAncestry;
}

export type GatewayBuildFacts = Pick<PeerVersionDeclaration, 'protocolVersion' | 'runtimeVersion'> &
  NodeBuildProvenance;

export interface NodeFreshnessResult {
  freshness: NodeFreshness;
  freshnessReason: string;
}

export function shortBuildSha(sha: string | undefined): string | undefined {
  return sha ? sha.slice(0, 7) : undefined;
}

/** Compact age of an ISO time, such as `5d`, `3h` or `12m`; undefined when unparseable. */
export function buildAge(builtAt: string | undefined, now = Date.now()): string | undefined {
  const at = builtAt ? Date.parse(builtAt) : Number.NaN;
  if (!Number.isFinite(at)) return undefined;
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

/** `abc1234 · 5d ago`, or undefined when the build reports neither. */
export function describeBuild(build: NodeBuildProvenance, now = Date.now()): string | undefined {
  const sha = shortBuildSha(build.buildSha);
  const age = buildAge(build.builtAt, now);
  if (!sha && !age) return undefined;
  return [sha, age && `${age} ago`].filter(Boolean).join(' · ');
}

/** `home` is the farm home the node reports; without it the script updates the prod instance. */
export function nodeDeployCommand(machine: string, home?: string): string {
  const command = `bash scripts/deploy-node.sh ${machine}`;
  const directory = home?.split('/').at(-1);
  if (!home || directory === '.farmslot') return command;
  if (directory === '.farmslot-dev') return `${command} --instance dev`;
  return `${command} --home '${home.replaceAll("'", `'\\''`)}'`;
}

const VERSION_FIELDS = [
  ['protocol', 'protocolVersion'],
  ['runtime', 'runtimeVersion'],
] as const;

/**
 * Classify a node against the gateway. Precedence: a broken floor (`versionMatch === false`),
 * then a release lag or lead, then the build SHA under equal releases.
 */
export function classifyNodeFreshness(input: NodeFreshnessInput): NodeFreshnessResult {
  const { node, gateway } = input;
  if (input.versionMatch === false)
    return {
      freshness: 'incompatible',
      freshnessReason:
        input.compatibilityReason ?? 'The node or gateway is below the other’s supported minimum.',
    };
  const lag: string[] = [];
  const lead: string[] = [];
  const unread: string[] = [];
  for (const [label, field] of VERSION_FIELDS) {
    const order = compareReleases(node[field], gateway[field]);
    const line = `${label} ${node[field]} vs gateway ${gateway[field]}`;
    if (order === -1) lag.push(line);
    else if (order === 1) lead.push(line);
    else if (order === undefined) unread.push(label);
  }
  if (lag.length) return { freshness: 'behind', freshnessReason: `Node ${lag.join(', ')}.` };
  if (lead.length) return { freshness: 'ahead', freshnessReason: `Node ${lead.join(', ')}.` };
  // Equal builds mean nothing until every release is known to match.
  if (unread.length)
    return {
      freshness: 'unknown',
      freshnessReason: `No comparable ${unread.join(' and ')} release on both sides.`,
    };
  const nodeSha = node.buildSha;
  const gatewaySha = gateway.buildSha;
  if (nodeSha === gatewaySha)
    return {
      freshness: 'current',
      freshnessReason: nodeSha
        ? `Same release and build ${shortBuildSha(nodeSha)}.`
        : 'Same published release; neither side reports a build SHA.',
    };
  if (!nodeSha || !gatewaySha)
    return {
      freshness: 'unknown',
      freshnessReason: `Same release, but the ${nodeSha ? 'gateway' : 'node'} reports no build SHA.`,
    };
  const pair = `node ${shortBuildSha(nodeSha)}, gateway ${shortBuildSha(gatewaySha)}`;
  switch (input.ancestry?.(nodeSha, gatewaySha) ?? 'unknown') {
    case 'ancestor':
      return { freshness: 'behind', freshnessReason: `Node build is older (${pair}).` };
    case 'diverged':
      return { freshness: 'behind', freshnessReason: `Node build diverged (${pair}).` };
    case 'descendant':
      return { freshness: 'ahead', freshnessReason: `Node build is newer (${pair}).` };
    default:
      return {
        freshness: 'unknown',
        freshnessReason: `Same release, builds differ and their order is not known yet (${pair}).`,
      };
  }
}

/** A node that should be redeployed, or whose native host still waits to refresh. */
export function nodeNeedsRefresh(info: {
  freshness?: NodeFreshness;
  nativeHostSkew?: boolean;
}): boolean {
  return (
    info.freshness === 'behind' || info.freshness === 'incompatible' || info.nativeHostSkew === true
  );
}

/** Multi-line operator explanation shared by the Fleet badge, the Chat header and the CLI. */
export function nodeDriftDetail(
  machine: string,
  node: PeerVersionDeclaration &
    NodeBuildProvenance & {
      freshness?: NodeFreshness;
      freshnessReason?: string;
      nativeHostSkew?: boolean;
      nativeHostRuntimeVersion?: string;
    },
  gateway: GatewayBuildFacts,
  now = Date.now(),
): string {
  const side = (label: string, v: GatewayBuildFacts) =>
    `${label}: protocol ${v.protocolVersion ?? '?'} / runtime ${v.runtimeVersion ?? '?'}` +
    ` · build ${describeBuild(v, now) ?? 'unknown'}`;
  return [
    node.freshnessReason,
    side(`Node ${machine}`, node),
    side('Gateway', gateway),
    node.nativeHostSkew
      ? `Native host still runs runtime ${node.nativeHostRuntimeVersion ?? 'an older build'}; it refreshes when its sessions go idle.`
      : undefined,
    `Update: ${nodeDeployCommand(machine)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** The gateway side of a `nodes.list` answer, as `nodeDriftDetail` reads it. */
export function nodesListGateway(result: {
  gatewayProtocolVersion?: string;
  gatewayRuntimeVersion?: string;
  gatewayBuildSha?: string;
  gatewayBuiltAt?: string;
}): GatewayBuildFacts {
  return {
    protocolVersion: result.gatewayProtocolVersion,
    runtimeVersion: result.gatewayRuntimeVersion,
    buildSha: result.gatewayBuildSha,
    builtAt: result.gatewayBuiltAt,
  };
}
