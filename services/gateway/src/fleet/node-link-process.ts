import { randomUUID } from 'node:crypto';

import {
  type ExecResult,
  NodeLinkFailure,
  type NodeLinkLease,
  type NodeLinkOperationRequest,
} from '@farmslot/protocol';

import { assertCleanupCurrent, cleanupSignal, trackCleanupCommand } from '../core/cleanup-scope.js';
import type { SlotVars } from '../core/config.js';
import type { ExecOnSlotOptions } from '../core/exec.js';
import { readSlotRow } from '../core/state.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { createNodeLinkCommandId, invokeNodeLink } from './node-link.js';
import { NodeTransportUnavailableError } from './node-rpc.js';

/** Extra admission/queueing headroom under transient CPU load for long-running commands. */
export const NODE_LINK_ADMISSION_GRACE_MS = 30_000;
/** Short-budget probes (e.g. `slot.check` within CLI's 30s idle timeout) skip extra grace unless opted in. */
export const NODE_LINK_ADMISSION_GRACE_MIN_TIMEOUT_MS = 30_000;

export function resolveNodeLinkAdmissionTimeoutMs(
  timeoutMs: number,
  explicitGraceMs?: number,
): number {
  const graceMs =
    explicitGraceMs !== undefined
      ? Math.max(0, explicitGraceMs)
      : timeoutMs > NODE_LINK_ADMISSION_GRACE_MIN_TIMEOUT_MS
        ? NODE_LINK_ADMISSION_GRACE_MS
        : 0;
  return timeoutMs + graceMs;
}

const fence = (row: Readonly<Record<string, unknown>> | null) =>
  JSON.stringify([
    row?.slot_epoch,
    row?.current_run_id ?? null,
    row?.handoff_run_id ?? null,
    row?.cleanup_run_id ?? null,
  ]);

/** The workspace lease of the run that owns, or is taking over, the slot. */
function slotLease(
  slotId: string,
  row: Readonly<Record<string, unknown>> | null,
): { lease?: NodeLinkLease } {
  const runId = [row?.current_run_id, row?.handoff_run_id].find((id) => typeof id === 'string');
  const epoch = row?.slot_epoch;
  if (typeof runId !== 'string' || !runId || typeof epoch !== 'number') return {};
  const leaseId = `workspace:${slotId}:${epoch}`;
  return { lease: { runId, contextId: 'workspace', leaseId, generation: String(epoch) } };
}

/** Existing framework/pack policy approves exact argv; models never submit a gateway shell field. */
export async function execThroughNodeLink(
  vars: SlotVars,
  argv: string[],
  options: ExecOnSlotOptions,
  environment: 'service' | 'login',
): Promise<ExecResult> {
  return executeThroughNodeLink(
    vars,
    {
      operation: 'process.run',
      input: {
        argv,
        cwd: options.cwd ?? vars.remoteRepo,
        timeoutMs: options.timeout ?? 10 * 60_000,
        ...(options.closeoutTimeoutMs ? { closeoutTimeoutMs: options.closeoutTimeoutMs } : {}),
        maxOutputBytes: options.maxBuffer ?? 8 * 1024 * 1024,
        environment,
      },
    },
    options,
  );
}

/**
 * Admits a command whose private stdin cannot use the link, which saves each input to disk. An
 * empty command passes the slot's lease, grant and ownership checks; the caller then sends the real
 * one only on the returned connection.
 */
export async function admitSlotCommand(
  vars: SlotVars,
  options: ExecOnSlotOptions,
): Promise<ConnectedNode | undefined> {
  const node = getNode(vars.machine);
  const expected = fence(await readSlotRow(vars.slotId));
  const admitted = await execThroughNodeLink(vars, ['true'], options, 'service');
  if (admitted.exitCode !== 0)
    throw new NodeLinkFailure(
      'EXECUTION_FAILED',
      `Node ${vars.machine} did not admit a command for ${vars.slotId}: ${admitted.stderr.trim()}`,
    );
  if (fence(await readSlotRow(vars.slotId)) !== expected)
    throw new NodeLinkFailure('STALE_AUTHORITY', 'Workspace changed before execution.');
  return node;
}

export async function taskRuntimeThroughNodeLink(
  vars: SlotVars,
  input: import('@farmslot/slot-config/task-runtime').TaskRuntimeRequest,
  options: ExecOnSlotOptions,
): Promise<ExecResult> {
  return executeThroughNodeLink(vars, { operation: 'task.runtime', input }, options);
}

/**
 * Runs a command with no effect under a lease no other command can hold, so the node refuses it
 * for exactly the open commands that would refuse the slot's next owner.
 */
export async function probeSlotAdmission(vars: SlotVars): Promise<void> {
  const id = randomUUID();
  await executeThroughNodeLink(
    vars,
    {
      operation: 'process.run',
      input: { argv: ['true'], cwd: '/', timeoutMs: 10_000, maxOutputBytes: 1024 },
    },
    { timeout: 10_000 },
    { runId: 'slot-admission-probe', contextId: 'workspace', leaseId: id, generation: '0' },
  );
}

async function executeThroughNodeLink(
  vars: SlotVars,
  request: NodeLinkOperationRequest,
  options: ExecOnSlotOptions,
  probeLease?: NodeLinkLease,
): Promise<ExecResult> {
  assertCleanupCurrent();
  const node = getNode(vars.machine);
  if (!node || !node.observationAuthority?.())
    throw new NodeTransportUnavailableError(
      vars.machine,
      !node ? 'not-connected' : 'disconnected',
      'Configured node link is offline.',
      { admitted: false },
    );
  if (!node.nodePrincipal)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Node has no issued execution identity.');
  const row = await readSlotRow(vars.slotId);
  const expected = fence(row);
  const principal = currentSessionOriginator();
  const timeoutMs = options.timeout ?? 10 * 60_000;
  const admissionTimeoutMs = resolveNodeLinkAdmissionTimeoutMs(timeoutMs, options.admissionGraceMs);
  const commandId = options.commandId ?? createNodeLinkCommandId(admissionTimeoutMs);
  const signal = cleanupSignal(options.signal);
  const receipt = await trackCleanupCommand(
    invokeNodeLink(request, {
      commandId,
      target: { nodeId: vars.machine, resourceId: vars.slotId },
      authority: {
        requester:
          principal.kind === 'principal'
            ? {
                principalId: principal.principalId,
                generation: principal.principalGeneration ?? 0,
              }
            : { kind: 'system' },
        executor: node.nodePrincipal,
        grantId: `process:${commandId}`,
        approvalId: `framework:${commandId}`,
        approval: 'framework',
        ...(probeLease ? { lease: probeLease } : slotLease(vars.slotId, row)),
      },
      timeoutMs: admissionTimeoutMs,
      signal,
      ...(options.nodeLinkLane ? { lane: options.nodeLinkLane } : {}),
      ...(options.nodeLinkMode ? { mode: options.nodeLinkMode } : {}),
      assertCurrent: async () => {
        assertCleanupCurrent();
        signal?.throwIfAborted();
        if (getNode(vars.machine) !== node || fence(await readSlotRow(vars.slotId)) !== expected)
          throw new NodeLinkFailure(
            'STALE_AUTHORITY',
            'Workspace or enrolled node changed before execution.',
          );
      },
      onDispatch: options.onDispatch,
      onOutput: (stream, text) => options.onOutput?.(stream, text),
      onReset: (snapshot) => {
        options.onOutput?.(
          'stderr',
          '\n[output window expired; resynchronized snapshot follows]\n',
        );
        if (
          snapshot &&
          typeof snapshot === 'object' &&
          'text' in snapshot &&
          typeof snapshot.text === 'string'
        )
          options.onOutput?.('stdout', snapshot.text);
      },
    }),
  );
  if (receipt.state !== 'completed')
    throw new NodeLinkFailure(
      receipt.error?.code ?? 'EXECUTION_FAILED',
      receipt.error?.message ?? 'Node execution did not complete.',
    );
  const result = receipt.result;
  if (
    !result ||
    typeof result !== 'object' ||
    !('exitCode' in result) ||
    typeof result.exitCode !== 'number' ||
    !('stdout' in result) ||
    typeof result.stdout !== 'string' ||
    !('stderr' in result) ||
    typeof result.stderr !== 'string'
  )
    throw new NodeLinkFailure('INVALID_RECEIPT', 'Node returned an invalid process outcome.');
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
