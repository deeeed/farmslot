// Pre-restart drain: hold new disruptive work, report what still blocks a restart.

/** Typed refusal a draining node daemon returns for new non-control executions. */
export const NODE_DRAINING = 'NODE_DRAINING';

export interface DrainState {
  draining: boolean;
  /** Identifies the hold one `begin` opened; a later `begin` replaces it with a new id. */
  holdId?: string;
  drainingSince?: string;
  reason?: string;
  /** The drain cancels itself at this time so a crashed caller cannot wedge admissions. */
  expiresAt?: string;
  /**
   * Cancel was asked while the node daemon could not acknowledge it. The daemon may still refuse
   * executions, so placement stays off the machine until it acknowledges on reconnect or expiry.
   */
  cancelPending?: boolean;
}

/**
 * One in-flight disruptive pipeline step (prepare, dispatch, review, finalize/publish or complete),
 * the `slot-release` of a run that ended, or the `debrief` of an eval trial.
 */
export interface DrainBlocker {
  /** The run, or the slot id for a slot released without one. */
  runId: string;
  step: string;
  machine?: string;
  startedAt: string;
}

/** `begin` (default) opens or refreshes the drain, `status` reads it, `cancel` reopens admissions. */
export type DrainAction = 'begin' | 'status' | 'cancel';

export interface GatewayDrainParams {
  action?: DrainAction;
  /**
   * On `begin`: the caller's own id for the hold it opens (else the gateway picks one), so it
   * can always cancel exactly its own hold. On `cancel`: cancel only this hold, leaving one
   * another caller opened since untouched.
   */
  holdId?: string;
  reason?: string;
  /** Safety TTL in seconds (default 900, max 21600). */
  ttlSec?: number;
}

export interface GatewayDrainStatusResult extends DrainState {
  /** No disruptive step, slot release or debrief is in flight; monitoring runs and Chat sessions never count. */
  drained: boolean;
  blocking: DrainBlocker[];
}

export interface NodeDrainParams extends GatewayDrainParams {
  machine: string;
}

/** The node daemon's own census: requests it admitted that have not settled. */
export interface NodeDaemonDrainStatus extends DrainState {
  activeExecs: number;
  activeNodeLinkCommands: number;
  drained: boolean;
}

export interface NodeDrainStatusResult extends DrainState {
  machine: string;
  /** Gateway steps on this machine and daemon executions have all settled. */
  drained: boolean;
  blocking: DrainBlocker[];
  /** Null while the daemon is disconnected or not yet asked to drain. */
  node: NodeDaemonDrainStatus | null;
  /** Set while the gateway cannot reach the daemon to count its executions; never drained then. */
  daemonUnavailable?: string;
}
