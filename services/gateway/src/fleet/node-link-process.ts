import { randomUUID } from 'node:crypto';

import {
  type ExecResult,
  NodeLinkFailure,
  type NodeLinkLease,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
  type NodeLinkWriteFilesInput,
} from '@farmslot/protocol';

import { assertCleanupCurrent, cleanupSignal, trackCleanupCommand } from '../core/cleanup-scope.js';
import type { SlotVars } from '../core/config.js';
import type { ExecOnSlotOptions } from '../core/exec.js';
import { readSlotRow } from '../core/state.js';
import { tmuxSessionProbeTarget } from '../core/tmux-snippet.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { getNode } from './machine-registry.js';
import { assertNodeTakesStdin } from './node-exec-options.js';
import { createNodeLinkCommandId, invokeNodeLink } from './node-link.js';
import { forgetNodeLinkTmux, knownNodeLinkTmux } from './node-link-tmux.js';
import { nodeLinkOffline } from './node-transport-errors.js';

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
 * Runs shell text on the slot's node. Text that only asks tmux about a session goes as exact argv:
 * a read needs no durable receipt, and so no disk writes on either side.
 */
export async function execShellThroughNodeLink(
  vars: SlotVars,
  script: string,
  options: ExecOnSlotOptions,
): Promise<ExecResult> {
  const target = tmuxSessionProbeTarget(script);
  const tmux = target === undefined ? undefined : knownNodeLinkTmux(vars.machine);
  if (target !== undefined && tmux) {
    const probe = await execThroughNodeLink(
      vars,
      [tmux, 'has-session', '-t', target],
      { ...options, nodeLinkMode: 'ephemeral' },
      'login',
    );
    if (probe.spawnErrorCode === undefined) return probe;
    // Tmux moved since the node reported it. The shell text looks it up again.
    forgetNodeLinkTmux(vars.machine);
  }
  const argv =
    vars.osType === 'darwin' || vars.osType === 'macos'
      ? ['/bin/zsh', '-f', '-c', script]
      : ['/bin/bash', '--noprofile', '--norc', '-c', script];
  return execThroughNodeLink(vars, argv, options, 'login');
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

/** Writes files into the slot's checkout, under the same lease and ownership checks as commands. */
export async function writeFilesThroughNodeLink(
  vars: SlotVars,
  files: NodeLinkWriteFilesInput['files'],
  options: ExecOnSlotOptions,
): Promise<void> {
  const input = { root: vars.remoteRepo, relPath: '.', files };
  await runThroughNodeLink(vars, { operation: 'file.write-files', input }, options);
}

/**
 * Ephemeral existence check for a confined file inside the slot checkout. Returns `undefined` when
 * the node lacks inline-grant ephemeral `file.inspect` or another error occurs so the caller can
 * fall back cleanly.
 */
export async function inspectSlotFileExistsThroughNodeLink(
  vars: SlotVars,
  relPath: string,
  timeoutMs = 5_000,
): Promise<boolean | undefined> {
  const node = getNode(vars.machine);
  if (node?.nodeLink?.inlineGrant !== 1) return undefined;
  try {
    await runThroughNodeLink(
      vars,
      { operation: 'file.inspect', input: { root: vars.remoteRepo, relPath } },
      { timeout: timeoutMs, nodeLinkLane: 'control', nodeLinkMode: 'ephemeral' },
    );
    return true;
  } catch (error) {
    if (error instanceof NodeLinkFailure && /ENOENT/u.test(error.message)) return false;
    return undefined;
  }
}

async function runThroughNodeLink(
  vars: SlotVars,
  request: NodeLinkOperationRequest,
  options: ExecOnSlotOptions,
  probeLease?: NodeLinkLease,
): Promise<NodeLinkReceipt> {
  assertCleanupCurrent();
  const node = getNode(vars.machine);
  if (!node || !node.observationAuthority?.())
    throw nodeLinkOffline(vars.machine, Boolean(node), { admitted: false });
  if (!node.nodePrincipal)
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Node has no issued execution identity.');
  assertNodeTakesStdin(node, options.stdin, node.nodeLink?.stdin === 1);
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
      ...(request.operation.startsWith('file.') ? { root: vars.remoteRepo } : {}),
      timeoutMs: admissionTimeoutMs,
      signal,
      stdin: options.stdin,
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
  return receipt;
}

async function executeThroughNodeLink(
  ...args: Parameters<typeof runThroughNodeLink>
): Promise<ExecResult> {
  const { result } = await runThroughNodeLink(...args);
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
  const { exitCode, stdout, stderr } = result;
  const spawnErrorCode = 'spawnErrorCode' in result ? result.spawnErrorCode : undefined;
  return {
    ...{ exitCode, stdout, stderr },
    ...(typeof spawnErrorCode === 'string' ? { spawnErrorCode } : {}),
  };
}
