import { randomUUID } from 'node:crypto';

import {
  type ExecResult,
  type NodeTmuxPane,
  tmuxSessionCwdError,
  type TmuxWorkerCreateSessionParams,
  type TmuxWorkerCreateSessionResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { resolveMachinePoolConfig } from '../fleet/machine-pool.js';
import { getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { publishWorkerResources } from '../resources/worker-changes.js';
import { createTmuxSessionArgv, endTmuxSessionArgv } from '../runtime/tmux-session-control.js';

import { tmuxWorkerAllowedByConfig, tmuxWorkerFromNodePane } from './tmux-workers.js';

function assertCreateParams(params: TmuxWorkerCreateSessionParams): void {
  if (
    !params ||
    typeof params.nodeId !== 'string' ||
    !params.nodeId.trim() ||
    Object.keys(params).some((key) => key !== 'nodeId' && key !== 'cwd')
  )
    throw new GatewayMethodError('INVALID_PARAMS', 'Choose a terminal machine');
  const cwdError = params.cwd === undefined ? undefined : tmuxSessionCwdError(params.cwd);
  if (cwdError) throw new GatewayMethodError('INVALID_PARAMS', cwdError);
}

const PANE_TEXT = ['window', 'pane', 'cwd', 'windowName', 'title', 'command'] as const;
type CreatedPane = Record<'session' | 'paneId' | (typeof PANE_TEXT)[number], string> & {
  pid: number;
};

function isCreatedPane(value: unknown, session: string): value is CreatedPane {
  if (!value || typeof value !== 'object') return false;
  const pane = value as Partial<CreatedPane>;
  return (
    pane.session === session &&
    /^%\d+$/.test(pane.paneId ?? '') &&
    Number.isSafeInteger(pane.pid) &&
    (pane.pid ?? 0) > 0 &&
    PANE_TEXT.every((field) => typeof pane[field] === 'string')
  );
}

/** The new pane as its machine reports it, or the reason the machine refused the folder. */
function createdPane(stdout: string, session: string): NodeTmuxPane & { pid: number } {
  const value: unknown = JSON.parse(stdout);
  if (value && typeof value === 'object' && 'cwdError' in value)
    throw new GatewayMethodError('INVALID_PARAMS', String(value.cwdError));
  if (!isCreatedPane(value, session))
    throw new Error(
      'Terminal creation returned an invalid identity; check the session list before retrying',
    );
  const { window, pane, paneId, pid, cwd, windowName, title, command } = value;
  return { session, window, pane, paneId, target: paneId, pid, cwd, windowName, title, command };
}

/** Admin-only creation of a fresh shell. It never attaches to or replaces managed work. */
export async function tmuxWorkerCreateSession(
  params: TmuxWorkerCreateSessionParams,
): Promise<TmuxWorkerCreateSessionResult> {
  assertCreateParams(params);
  const pools = await loadPoolConfigs();
  const pool = resolveMachinePoolConfig(pools, params.nodeId);
  const node = getNode(params.nodeId);
  if (!pool || !node)
    throw new GatewayMethodError('NODE_UNAVAILABLE', 'Terminal machine is not connected');
  const session = 'cc-terminal-' + randomUUID();
  const result = (await sendNodeRequest(
    node,
    'exec',
    { argv: createTmuxSessionArgv(session, params.cwd), timeout: 10_000 },
    { timeout: 15_000, requireSameConnection: true },
  )) as ExecResult;
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not create terminal');
  const pane = createdPane(result.stdout, session);
  const summary = tmuxWorkerFromNodePane({ nodeId: params.nodeId, pane, observedAt: Date.now() });
  if (!tmuxWorkerAllowedByConfig(pool.tmuxWorkers, summary)) {
    const cleanup = (await sendNodeRequest(
      node,
      'exec',
      {
        argv: endTmuxSessionArgv({ worker: summary.ref, expectedPid: pane.pid }),
        timeout: 10_000,
      },
      { timeout: 15_000, requireSameConnection: true },
    )) as ExecResult;
    if (cleanup.exitCode !== 0)
      throw new Error('Machine policy hides the created terminal and cleanup failed: ' + session);
    throw new Error('Machine policy excludes new terminal sessions');
  }
  publishWorkerResources(params.nodeId);
  return { worker: summary.ref, pid: pane.pid };
}
