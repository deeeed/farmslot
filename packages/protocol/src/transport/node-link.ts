export const NODE_LINK_RECEIPT_RETENTION_MS = 5 * 60_000;

/** ADR-008 Amendment 3. Infrastructure identity is independent of runner transport. */
export const NODE_LINK_LIMITS = {
  frameBytes: 1024 * 1024,
  chunkBytes: 64 * 1024,
  queuedBytes: 8 * 1024 * 1024,
  inFlight: 32,
  reservedControl: 8,
  streamBytes: 256 * 1024,
  /** Bounds of the adaptive window for peers that negotiate `streamWindow`. */
  streamWindowMinBytes: 64 * 1024,
  streamWindowMaxBytes: 1024 * 1024,
} as const;

export type NodeLinkPriority = 'control' | 'interactive' | 'bulk';

export interface NodeLinkCapabilities {
  commands?: 1;
  operations?: import('./node-link-operations.js').NodeLinkOperation[];
  streams?: 1;
  priority?: 1;
  /** Supports sequenced direct PTY stdin writes (`node.link.terminal.write`). */
  terminalWrite?: 1;
  /** Reports, awaits and cancels a resource's unfinished commands (`node.link.resource.settle`). */
  resourceSettle?: 1;
  /** Runs reads and terminal attachments from one request with a memory-only receipt. */
  ephemeral?: 1;
  /** Takes the gateway's stream window with a command instead of the fixed `streamBytes`. */
  streamWindow?: 1;
  /** Takes a durable command's grant with it, and runs `file.inspect` as an ephemeral read. */
  inlineGrant?: 1;
  /** Runs read-only `tmux capture-pane -p` probes with a memory-only receipt. */
  ephemeralCapture?: 1;
  /** Takes private process stdin beside a command, outside its durable record. */
  stdin?: 1;
}

/** Waits for commands that would refuse the resource's next owner. */
export interface NodeLinkSettleParams {
  resourceId: string;
  /** Longest wait; the reply comes as soon as nothing is left. */
  waitMs: number;
  /** Consider only this run's commands. */
  runId?: string;
  /** Cancel what is still running after this long. */
  cancelAfterMs?: number;
}

export interface NodeLinkUnsettledCommand {
  commandId: string;
  /** Absent when the node retains no receipt for the command. */
  operation?: string;
  runId?: string;
  /** `queued` was never started; `unknown` ended without a confirmed outcome. */
  state: NodeLinkCommandState | 'queued';
}

export interface NodeLinkSettleResult {
  unsettled: NodeLinkUnsettledCommand[];
}

export interface NodeLinkPrincipal {
  principalId: string;
  generation: number;
}

export interface NodeLinkLease {
  runId: string;
  contextId: string;
  leaseId: string;
  generation: string;
}

export interface NodeLinkAuthority {
  requester: NodeLinkPrincipal | { kind: 'system' };
  executor: NodeLinkPrincipal;
  grantId: string;
  approvalId: string;
  approval: 'ask' | 'bypass' | 'framework';
  lease?: NodeLinkLease;
}

/** A resource reference is resolved by its adapter, never by a runner-name branch. */
export interface NodeLinkTarget {
  nodeId: string;
  resourceId: string;
}

export interface NodeLinkCommand<Input = unknown> {
  commandId: string;
  operation: string;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  expiresAt: number;
  input: Input;
}

export type NodeLinkCommandState =
  | 'admitted'
  | 'running'
  | 'cancel-requested'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export interface NodeLinkError {
  code: string;
  message: string;
}

/** Audit metadata contains identifiers/digests only. Protected result payloads stay separate. */
export interface NodeLinkReceipt<Result = unknown> {
  commandId: string;
  digest: string;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  operation: string;
  expiresAt: number;
  admittedAt: number;
  state: NodeLinkCommandState;
  closeoutConfirmed: boolean;
  settledAt?: number;
  result?: Result;
  error?: NodeLinkError;
}

export interface NodeLinkCursor {
  streamId: string;
  incarnation: string;
  offset: number;
}

export interface NodeLinkStreamFrame<Payload = unknown> extends NodeLinkCursor {
  authority: NodeLinkAuthority;
  target: NodeLinkTarget;
  payload: Payload;
}

export type NodeLinkResumeResult<Payload = unknown> =
  | { kind: 'replay'; frames: NodeLinkStreamFrame<Payload>[]; cursor: NodeLinkCursor }
  | {
      kind: 'reset';
      reason: 'expired' | 'gap' | 'source-replaced';
      snapshot: Payload;
      cursor: NodeLinkCursor;
    };

export class NodeLinkFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: { admitted: false },
  ) {
    super(message);
    this.name = 'NodeLinkFailure';
  }
}

export function isNodeLinkTerminal(state: NodeLinkCommandState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const identity = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function isNodeLinkPrincipal(value: unknown): value is NodeLinkPrincipal {
  return (
    record(value) &&
    identity(value.principalId) &&
    Number.isSafeInteger(value.generation) &&
    typeof value.generation === 'number' &&
    value.generation >= 0
  );
}

export function isNodeLinkAuthority(value: unknown): value is NodeLinkAuthority {
  if (
    !record(value) ||
    !isNodeLinkPrincipal(value.executor) ||
    !identity(value.grantId) ||
    !identity(value.approvalId) ||
    !['ask', 'bypass', 'framework'].includes(String(value.approval))
  )
    return false;
  if (
    !isNodeLinkPrincipal(value.requester) &&
    !(record(value.requester) && value.requester.kind === 'system')
  )
    return false;
  const lease = value.lease;
  return (
    lease === undefined ||
    (record(lease) &&
      ['runId', 'contextId', 'leaseId', 'generation'].every((field) => identity(lease[field])))
  );
}

export function isNodeLinkTarget(value: unknown): value is NodeLinkTarget {
  return record(value) && identity(value.nodeId) && identity(value.resourceId);
}

/** Deadline-bearing keys remain expired after their settled receipt has been pruned. */
export function nodeLinkCommandDeadline(commandId: string): number | undefined {
  const match = /^nl1:([0-9]{1,16}):[^:]+$/.exec(commandId);
  if (!match) return undefined;
  const deadline = Number(match[1]);
  return Number.isSafeInteger(deadline) && deadline > 0 ? deadline : undefined;
}

export function isNodeLinkCommand(value: unknown): value is NodeLinkCommand {
  return (
    record(value) &&
    identity(value.commandId) &&
    identity(value.operation) &&
    isNodeLinkTarget(value.target) &&
    isNodeLinkAuthority(value.authority) &&
    finite(value.expiresAt) &&
    (!value.commandId.startsWith('nl1:') ||
      nodeLinkCommandDeadline(value.commandId) === value.expiresAt) &&
    Object.hasOwn(value, 'input') &&
    Object.keys(value).every((key) =>
      ['commandId', 'operation', 'target', 'authority', 'expiresAt', 'input'].includes(key),
    )
  );
}

export function isNodeLinkReceipt(value: unknown): value is NodeLinkReceipt {
  return (
    record(value) &&
    identity(value.commandId) &&
    typeof value.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.digest) &&
    identity(value.operation) &&
    isNodeLinkTarget(value.target) &&
    isNodeLinkAuthority(value.authority) &&
    finite(value.expiresAt) &&
    finite(value.admittedAt) &&
    [
      'admitted',
      'running',
      'cancel-requested',
      'completed',
      'failed',
      'cancelled',
      'unknown',
    ].includes(String(value.state)) &&
    typeof value.closeoutConfirmed === 'boolean' &&
    (value.settledAt === undefined || finite(value.settledAt)) &&
    (value.error === undefined ||
      (record(value.error) &&
        identity(value.error.code) &&
        typeof value.error.message === 'string'))
  );
}
