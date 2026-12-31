import { createHash, randomUUID } from 'node:crypto';

import type {
  Run,
  SlotAgentTargetParams,
  TerminalScrollDirection,
  TerminalScrollResult,
} from '@farmslot/protocol';

import { execFileArgv, isLocal } from '../core/exec.js';
import { withSlotCommandExecutor } from '../core/exec-scope.js';
import { GatewayMethodError } from '../core/method-error.js';
import { shellQuote } from '../core/tmux.js';
import { loadPoolConfigs } from '../fleet/state.js';
import { resolveReviewWorkspacePool } from '../review-workspaces/pool.js';
import * as nativeNode from '../runners/native/node.js';
import {
  assertRunnerPromptSent,
  captureRunnerPromptAcceptanceBaseline,
  getRunnerObservability,
  sendRunnerPrompt,
  submitRunnerPrompt,
} from '../runners/registry.js';
import { reviewWorkspaceRunnerVars } from '../runners/review-startup.js';
import { reviewTmuxOperation, reviewTmuxSession } from '../runners/review-tmux.js';
import { getRun } from '../runs/store.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';

import type { PtyAttachOptions } from './pty-stream.js';
import { type PaneInputRecord, tmuxPaneInputRecord } from './terminal-input-sequence.js';
import {
  assertTmuxExitCopyModeResult,
  isUnknownNodeMethodError,
  parseTmuxScrollShellResult,
  tmuxExitCopyModeShellCommand,
  tmuxScrollShellCommand,
} from './terminal-scroll.js';
import { assertTerminalLinked } from './terminal-transport.js';

export function isWorkspaceTerminal(
  params: Pick<SlotAgentTargetParams, 'slotId' | 'runId'>,
): boolean {
  return !params.slotId && Boolean(params.runId);
}

export function workspaceTerminalKey(runId: string): string {
  return `workspace:${runId}`;
}

export async function resolveWorkspaceTerminal(params: SlotAgentTargetParams) {
  if (
    params.slotId ||
    !params.runId ||
    params.role ||
    params.contextId ||
    params.target ||
    params.bareSession
  )
    throw new Error('Worktree terminals require only a run ID');
  const run = getRun(params.runId);
  if (!run?.reviewWorkspace || run.slotId !== null || run.reviewWorkspace.cleanedAt)
    throw new Error('The review worktree is no longer available');
  if (run.reviewWorkspace.retirement)
    throw new Error('The review worktree is being reclaimed after retention expiry');
  if (run.reviewWorkspace.transferredTo)
    throw new GatewayMethodError(
      'STALE_AUTHORITY',
      `The review worktree has been transferred to run ${run.reviewWorkspace.transferredTo.runId}`,
    );
  assertNativeRunOwner(run);
  const pools = await loadPoolConfigs();
  const pool = resolveReviewWorkspacePool(pools, run.reviewWorkspace.machine, run.project);
  const local = isLocal(pool.host, pool.machine);
  if ((local ? 'local' : pool.machine) !== run.reviewWorkspace.executionNodeId)
    throw new Error('Review worktree execution node changed');
  return {
    run,
    key: workspaceTerminalKey(run.id),
    session: run.transport === 'tmux' ? reviewTmuxSession(run) : reviewWorkspaceShellSession(run),
    local,
  };
}

/** Attaches to a workspace terminal on its node, for as long as it stays the one resolved here. */
export function linkedWorkspacePty(
  params: SlotAgentTargetParams,
  { run, session }: { run: Run; session: string },
): PtyAttachOptions {
  const { machine, workspaceId } = run.reviewWorkspace!;
  return {
    nodeId: machine,
    assertCurrent: async () => {
      assertTerminalLinked(machine);
      const current = await resolveWorkspaceTerminal(params);
      if (current.run.reviewWorkspace?.workspaceId !== workspaceId || current.session !== session)
        throw new GatewayMethodError('STALE_AUTHORITY', 'Review workspace terminal changed');
    },
  };
}

export function reviewWorkspaceShellSession(run: Run): string {
  const workspace = run.reviewWorkspace!;
  const id = workspace.workspaceId;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid review workspace identity');
  if (!workspace.continuedFrom) return `review-shell-${id}`;
  const runTag = createHash('sha256').update(run.id).digest('hex').slice(0, 12);
  return `review-shell-${id}-${runTag}`;
}

// Create/inspect the exact owned shell on the execution node. User input still uses
// the existing terminal PTY; no runner process or app slot is allocated here.
const script = String.raw`
const fs=require('node:fs'),cp=require('node:child_process');
const input=JSON.parse(process.argv[1]),target=input.session;
const tmux=(args)=>cp.spawnSync('tmux',args,{cwd:'/',encoding:'utf8'});
const checked=(result)=>{if(result.status!==0)throw Error(result.stderr||result.error?.message||'tmux operation failed');return result.stdout.trim();};
const found=tmux(['has-session','-t','='+target]);
if(input.action==='stop'&&found.error&&found.error.code==='ENOENT'){process.stdout.write('[]');process.exit(0);}
if(found.status!==0&&found.status!==1)checked(found);
if(input.action==='ensure'){
 if(!fs.statSync(input.cwd).isDirectory())throw Error('Review checkout is unavailable');
 if(found.status===1)checked(tmux(['new-session','-d','-s',input.session,'-c',input.cwd,';','set-option','-t',target,'@farmslot-review-workspace',input.workspaceId,';','set-option','-t',target,'@farmslot-review-run',input.runId]));
}
if(found.status===1&&input.action!=='ensure'){process.stdout.write('[]');process.exit(0);}
if(checked(tmux(['show-option','-v','-t',target,'@farmslot-review-workspace']))!==input.workspaceId)throw Error('Review shell ownership changed');
if(input.runId){const ownerRun=tmux(['show-option','-v','-t',target,'@farmslot-review-run']);if(ownerRun.status===0&&ownerRun.stdout.trim()&&ownerRun.stdout.trim()!==input.runId){if(input.action==='stop'){process.stdout.write('[]');process.exit(0);}throw Error('Review shell belongs to another run');}}
if(input.action==='stop')checked(tmux(['kill-session','-t',target]));
else if(input.action==='snapshot')process.stdout.write(JSON.stringify(checked(tmux(['capture-pane','-p','-J','-t',target,'-S','-'+input.lines])).split('\n')));
else if(input.action==='send'){
 checked(tmux(['send-keys','-t',target,'-l',input.text]));
 if(input.enter)checked(tmux(['send-keys','-t',target,'Enter']));
}
`;

function assertCurrentWorkspaceScrollAuthority(run: Run, session: string) {
  assertNativeRunOwner(run);
  const current = getRun(run.id) ?? run;
  assertNativeRunOwner(current);
  const holder = current.reviewWorkspace?.transferredTo;
  if (holder) {
    throw new GatewayMethodError(
      'STALE_AUTHORITY',
      `Review workspace belongs to run ${holder.runId}`,
    );
  }
  const workspace = current.reviewWorkspace;
  if (
    !workspace ||
    workspace.cleanedAt ||
    workspace.retirement ||
    workspace.workspaceId !== run.reviewWorkspace?.workspaceId ||
    workspace.machine !== run.reviewWorkspace?.machine ||
    workspace.executionNodeId !== run.reviewWorkspace?.executionNodeId
  ) {
    throw new GatewayMethodError('STALE_AUTHORITY', 'Review workspace is no longer available');
  }
  const expectedSession =
    current.transport === 'tmux'
      ? reviewTmuxSession(current)
      : reviewWorkspaceShellSession(current);
  if (expectedSession !== session) {
    throw new GatewayMethodError('STALE_AUTHORITY', 'Review workspace terminal changed');
  }
  return { current, workspace };
}

/**
 * Scrolls a review workspace terminal via the workspace's recorded execution node and owner-bound
 * executor. Refuses transferred or cleaned workspaces before mutating tmux (including before any
 * fallback dispatch).
 */
export async function scrollWorkspaceTerminal(
  run: Run,
  session: string,
  direction: TerminalScrollDirection,
  lines: number,
): Promise<TerminalScrollResult & { paneId?: string }> {
  const { current, workspace } = assertCurrentWorkspaceScrollAuthority(run, session);
  if (workspace.executionNodeId === 'local') {
    const result = await execFileArgv(
      ['bash', '-c', tmuxScrollShellCommand(session, direction, lines)],
      { timeout: 5_000 },
    );
    return parseTmuxScrollShellResult(result, session);
  }
  const owner = current.nativeOwnerPrincipalId;
  if (!owner) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Remote review workspace has no owner');
  }
  try {
    const payload = (await nativeNode.requestNativeNode(
      owner,
      workspace.machine,
      'tmux.scroll',
      { session, direction, lines },
      5_000,
    )) as { scrolled?: unknown; paneId?: unknown } | undefined;
    const paneId =
      typeof payload?.paneId === 'string' && /^%\d+$/u.test(payload.paneId)
        ? payload.paneId
        : undefined;
    return {
      scrolled: payload?.scrolled !== false,
      ...(paneId ? { paneId } : {}),
    };
  } catch (error) {
    if (!isUnknownNodeMethodError(error)) throw error;
    // Recheck ownership and transfer state after awaiting the rejected RPC before fallback exec.
    const refreshed = assertCurrentWorkspaceScrollAuthority(run, session);
    const refreshedOwner = refreshed.current.nativeOwnerPrincipalId;
    if (!refreshedOwner) {
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'Remote review workspace has no owner');
    }
    const result = await nativeNode.execNativeNodeArgv(
      refreshedOwner,
      refreshed.workspace.machine,
      ['bash', '-c', tmuxScrollShellCommand(session, direction, lines)],
      5_000,
    );
    return parseTmuxScrollShellResult(result, session);
  }
}

/** Exits copy-mode on a review workspace terminal before forwarding direct PTY input. */
export async function exitWorkspaceCopyModeIfActive(run: Run, session: string): Promise<void> {
  const { current, workspace } = assertCurrentWorkspaceScrollAuthority(run, session);
  const command = tmuxExitCopyModeShellCommand(session);
  if (workspace.executionNodeId === 'local') {
    const result = await execFileArgv(['bash', '-c', command], { timeout: 5_000 });
    assertTmuxExitCopyModeResult(result, session);
    return;
  }
  const owner = current.nativeOwnerPrincipalId;
  if (!owner) {
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Remote review workspace has no owner');
  }
  const result = await nativeNode.execNativeNodeArgv(
    owner,
    workspace.machine,
    ['bash', '-c', command],
    5_000,
  );
  assertTmuxExitCopyModeResult(result, session);
}

/** The review shell pane's input record, read and written through the run owner's node. */
export function workspacePaneInputRecord(run: Run, session: string): PaneInputRecord {
  assertNativeRunOwner(run);
  const workspace = run.reviewWorkspace!;
  return tmuxPaneInputRecord(session, (command) =>
    workspace.executionNodeId === 'local'
      ? execFileArgv(['bash', '-c', command], { timeout: 5_000 })
      : nativeNode.execNativeNodeArgv(
          run.nativeOwnerPrincipalId!,
          workspace.machine,
          ['bash', '-c', command],
          5_000,
        ),
  );
}

/** Keep shared runner observations and input on the review owner's transport. */
export function withReviewWorkspaceExecutor<T>(
  run: Run,
  operation: (assertCurrent: () => void) => Promise<T>,
): Promise<T> {
  assertNativeRunOwner(run);
  const workspace = structuredClone(run.reviewWorkspace);
  if (!workspace) throw new Error('Review workspace is unavailable');
  const { workspaceId, machine, executionNodeId } = workspace;
  const owner = run.nativeOwnerPrincipalId;
  const generation = run.engineState?.generation ?? 0;
  const assertCurrent = () => {
    const current = getRun(run.id);
    if (
      !current?.reviewWorkspace ||
      current.reviewWorkspace.cleanedAt ||
      current.reviewWorkspace.transferredTo ||
      current.reviewWorkspace.workspaceId !== workspaceId ||
      current.reviewWorkspace.machine !== machine ||
      current.reviewWorkspace.executionNodeId !== executionNodeId ||
      current.nativeOwnerPrincipalId !== owner ||
      (current.engineState?.generation ?? 0) !== generation ||
      current.reviewWorkspace.checkoutPath !== workspace.checkoutPath ||
      current.reviewWorkspace.taskPath !== workspace.taskPath
    )
      throw new Error('Review workspace authority changed before runner input');
    assertNativeRunOwner(current);
  };
  return withSlotCommandExecutor(
    async (target, command, options) => {
      assertCurrent();
      if (target.machine !== machine) throw new Error('Review workspace execution target changed');
      if (executionNodeId === 'local') return execFileArgv(['bash', '-c', command], options);
      const body = `cd ${shellQuote(options.cwd ?? target.remoteRepo)} && ${command}`;
      if (!owner) throw new Error('Remote review workspace has no owner');
      return nativeNode.execNativeNodeArgv(
        owner,
        machine,
        ['bash', '-c', body],
        options.timeout ?? 10000,
      );
    },
    () => operation(assertCurrent),
  );
}

/** Reserve before a terminal command can start more work in a retained conversation. */
async function admitWorkspaceTerminalFollowup(run: Run, message?: string): Promise<string> {
  const vars = await reviewWorkspaceRunnerVars(run);
  const context = run.agentContexts?.find((entry) => entry.id === 'review');
  if (
    !vars ||
    vars.session !== reviewTmuxSession(run) ||
    !run.nativeOwnerPrincipalId ||
    !context?.runner ||
    !context.runnerSessionId ||
    !context.runnerSessionPath ||
    !getRunnerObservability(context.runner)?.getSessionDeliveryState
  )
    throw new Error('Retained reviewer input requires its exact observable conversation');
  const since = await captureRunnerPromptAcceptanceBaseline(vars, vars.session, context.runner);
  if (since === null) throw new Error('Retained reviewer input has no acceptance baseline');
  const { admitReviewWorkspaceFollowup } = await import('../review-workspaces/admission.js');
  const commandId = randomUUID();
  await admitReviewWorkspaceFollowup(run.id, commandId, {
    sessionId: context.runnerSessionId,
    sessionPath: context.runnerSessionPath,
    since,
    ...(message === undefined ? {} : { message }),
  });
  return commandId;
}

/** Enter/newline may submit; draft keys remain raw and do not reserve admission. */
export async function writeWorkspaceTerminalInput(
  run: Run,
  data: string,
  write: () => Promise<void> | void,
): Promise<void> {
  const current = getRun(run.id) ?? run;
  if (
    !current.reviewWorkspace ||
    current.reviewWorkspace.cleanedAt ||
    current.reviewWorkspace.retirement ||
    current.reviewWorkspace.transferredTo
  )
    throw new Error('The review worktree is no longer owned by this run');
  if (
    current.transport !== 'tmux' ||
    !current.reviewWorkspace.retainedAt ||
    !current.reviewResult ||
    !(data.includes('\r') || data.includes('\n'))
  ) {
    await write();
    return;
  }
  await withReviewWorkspaceExecutor(current, async (assertCurrent) => {
    await admitWorkspaceTerminalFollowup(current);
    assertCurrent();
    await write();
  });
}

function assertWorkspaceTerminalActive(run: Run): void {
  const latest = getRun(run.id) ?? run;
  if (latest.reviewWorkspace?.retirement)
    throw new Error('The review worktree is being reclaimed after retention expiry');
  if (latest.reviewWorkspace?.transferredTo)
    throw new GatewayMethodError(
      'STALE_AUTHORITY',
      `The review worktree has been transferred to run ${latest.reviewWorkspace.transferredTo.runId}`,
    );
}

async function assertWorkspaceTerminalStillOwned(
  run: Run,
  workspaceId: string,
  action: 'ensure' | 'stop' | 'snapshot' | 'send',
): Promise<void> {
  if (action === 'stop') return;
  const current = getRun(run.id);
  if (
    !current?.reviewWorkspace ||
    current.reviewWorkspace.cleanedAt ||
    current.reviewWorkspace.transferredTo ||
    current.reviewWorkspace.workspaceId !== workspaceId
  ) {
    if (action === 'ensure') await workspaceTerminalOperation(run, 'stop');
    throw new Error('Review worktree closed while opening its terminal');
  }
}

export async function workspaceTerminalOperation(
  run: Run,
  action: 'ensure' | 'stop' | 'snapshot' | 'send',
  input: { lines?: number; text?: string; enter?: boolean } = {},
) {
  assertNativeRunOwner(run);
  if (action !== 'stop') assertWorkspaceTerminalActive(run);
  if (run.transport === 'tmux' && action === 'ensure') {
    if (!(await reviewTmuxOperation(run, 'inspect')).exists)
      throw new Error('The reviewer terminal has not started yet');
    return [];
  }
  if (run.transport === 'tmux' && action === 'stop') return [];
  const workspace = run.reviewWorkspace!;
  const { machine } = workspace;
  const owner = run.nativeOwnerPrincipalId;
  const semanticSend = run.transport === 'tmux' && action === 'send' && input.enter !== false;
  const argv = [
    'node',
    '-e',
    script,
    JSON.stringify({
      action: semanticSend ? 'inspect' : action,
      session: run.transport === 'tmux' ? reviewTmuxSession(run) : reviewWorkspaceShellSession(run),
      workspaceId: workspace.workspaceId,
      runId: run.id,
      cwd: workspace.checkoutPath,
      ...input,
    }),
  ];
  const result =
    workspace.executionNodeId === 'local'
      ? await execFileArgv([process.execPath, ...argv.slice(1)], { timeout: 10000 })
      : await nativeNode.execNativeNodeArgv(
          run.nativeOwnerPrincipalId!,
          workspace.machine,
          argv,
          10000,
        );
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Review shell operation failed');
  if (semanticSend) {
    const vars = await reviewWorkspaceRunnerVars(run);
    const context = run.agentContexts?.find((entry) => entry.id === 'review');
    const runner = context?.runner;
    if (!vars || !runner || vars.session !== reviewTmuxSession(run))
      throw new Error('The owning reviewer runner context is unavailable; no input was sent');
    const retainedSession =
      context?.runnerSessionId && context.runnerSessionPath
        ? { sessionId: context.runnerSessionId, sessionPath: context.runnerSessionPath }
        : undefined;
    await withReviewWorkspaceExecutor(run, async () => {
      if (run.reviewWorkspace?.retainedAt && run.reviewResult) {
        const { settleReviewWorkspaceFollowups } =
          await import('../review-workspaces/admission.js');
        if (!owner) throw new Error('Retained reviewer input has no owner');
        const commandId = await admitWorkspaceTerminalFollowup(run, input.text ?? '');
        const outcome = await submitRunnerPrompt(vars, vars.session, runner, input.text ?? '', {
          retainedSession,
        });
        if (outcome === 'held-untouched')
          await settleReviewWorkspaceFollowups(machine, owner, undefined, {
            runId: run.id,
            commandId,
          });
        assertRunnerPromptSent(outcome);
        return;
      }
      await sendRunnerPrompt(vars, vars.session, runner, input.text ?? '', { retainedSession });
    });
  }
  await assertWorkspaceTerminalStillOwned(run, workspace.workspaceId, action);
  return action === 'snapshot' ? (JSON.parse(result.stdout) as string[]) : [];
}
