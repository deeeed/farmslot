import type { NodeFarmPaths } from '../node/farm-paths.js';
import type { NodeBuildProvenance, NodeFreshness } from '../node-freshness.js';
import type { PeerVersionDeclaration } from '../peer-versions.js';
import type { NodeLinkCapabilities } from '../transport/node-link.js';
import type { NodeObservationCapabilities } from '../transport/observations.js';

/** What a node reports about its native host on `node.connect` (and native metadata reads). */
export interface NodeNativeHostState {
  /** Runtime release the detached native host loaded, when it differs from the node's. */
  nativeHostRuntimeVersion?: string;
  /** The native host runs an older runtime and refreshes once its sessions go idle. */
  nativeHostSkew?: boolean;
  /** Content hash of the runtime code a skewed native host loaded. */
  nativeHostRuntimeBuild?: string;
  /** Eval capsule version a skewed native host loaded; absent on hosts from before it existed. */
  nativeHostEvalCapsuleVersion?: number;
  /** A skewed host must not run native eval trials; older nodes omit it, which reads as true. */
  nativeHostEvalCapsuleIncompatible?: boolean;
}

export interface NodeInfo extends PeerVersionDeclaration, NodeBuildProvenance, NodeNativeHostState {
  farmPaths?: NodeFarmPaths;
  machine: string;
  pid: number;
  nodeLink?: NodeLinkCapabilities;
  connectedAt: string;
  version?: string;
  versionMatch?: boolean;
  compatibilityReason?: string;
  /** Additive to `versionMatch`: whether this compatible node runs older or newer code. */
  freshness?: NodeFreshness;
  freshnessReason?: string;
  uptime?: number;
  /** This node can cancel exec requests on their original connection. */
  execCancellation?: boolean;
  /** This node supports version 1 of hosted task initialization and receipt verification. */
  taskRuntime?: 1;
  /** This node checks `expectedHash` on file writes, renames and deletes. */
  conditionalWrites?: boolean;
  /** This node types a `tmux.send` carrying `seq` once per (pane, stream, n). */
  terminalInputSequence?: boolean;
  /** The observations and reads this node declared when it connected, such as `batchReads`. */
  observationCapabilities?: NodeObservationCapabilities;
  /** The last connection refused because this node already held the machine. */
  lastRefusedDuplicate?: { pid: number; at: string };
}

export interface NodesListResult {
  nodes: NodeInfo[];
  gatewayProtocolVersion: string;
  gatewayCompatibility?: PeerVersionDeclaration;
  gatewayBuildSha?: string;
  gatewayBuiltAt?: string;
  gatewayRuntimeVersion?: string;
}

/** Build, native-host and simulator-viewer facts a node adds to `node.connect`. */
export type NodeRegistrationParams = NodeBuildProvenance &
  NodeNativeHostState & {
    /** This node picks the simulator viewer app when `screen.subscribe` names none. */
    resolvesSimulatorViewer?: true;
  };

export interface NodeRegistrationResult extends PeerVersionDeclaration, NodeBuildProvenance {
  registered: boolean;
  /** A member's machine waiting for an administrator. It gets no command until it reconnects. */
  pending?: true;
  /** Gateway-owned executable overrides. An empty map explicitly clears overrides. */
  nativeObservationExecutables?: Record<string, string>;
  nodeLink?: NodeLinkCapabilities;
}

export interface NodeDeployParams {
  machine: string;
  /** deploy-node.sh `--instance`; the script deploys `prod` when omitted. */
  instance?: 'dev' | 'prod';
  /** Absolute, owner-only token file on the gateway host; passed to the script by path only. */
  nodeTokenFile?: string;
}

export interface NodeDeployResult {
  machine: string;
  success: boolean;
  output: string;
}

/** Bounded time for a scoped command to finish its authored teardown. */
export const NODE_EXEC_CLOSEOUT_MS = 5_000;

interface NodeExecCommonParams {
  /** Cancel this execution when its gateway connection closes. */
  requestScoped?: boolean;
  /** Time allowed for signal handlers and teardown before forced termination. */
  closeoutTimeoutMs?: number;
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  /** Policy-selected exports; values never cross the control link. */
  environment?: 'service' | 'login';
  /** Written to the command's stdin, then closed: keeps payloads off the process argv. */
  stdin?: string;
}

export type NodeExecParams =
  | (NodeExecCommonParams & { cmd: string; argv?: never })
  | (NodeExecCommonParams & { argv: string[]; cmd?: never });

/** Subscribe for the execution lifetime, including cancellation before subscription. */
export function observeNodeExecAbort(
  signal: AbortSignal | undefined,
  onAbort: () => void,
): () => void {
  if (signal?.aborted) {
    onAbort();
    return () => {};
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  return () => signal?.removeEventListener('abort', onAbort);
}

/** Share one termination deadline across cancellation, timeout and output-limit failures. */
export function createNodeExecCloseout(
  signalProcess: (signal: 'SIGTERM' | 'SIGKILL') => void,
  timeoutMs = NODE_EXEC_CLOSEOUT_MS,
  onForced?: () => void,
): { terminate(): void; dispose(): void } {
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    terminate() {
      if (stopping) return;
      stopping = true;
      signalProcess('SIGTERM');
      timer = setTimeout(() => {
        onForced?.();
        signalProcess('SIGKILL');
      }, timeoutMs);
      timer.unref?.();
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}
