// Farmslot Chat (native) refinement sessions shared by roadmap and backlog, and the transport choice
// between them and the tmux refinement terminal.
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  isSessionTransport,
  Methods,
  type NativeApprovalMode,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type Principal,
  type RefinementNativeSession,
  type RefinementSessionTransportStatus,
  type RefinementTransportResult,
  type SafetyTier,
  type SessionTransport,
  type TmuxWorkerRef,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { readSessionTransportSettings } from '../methods/session-transport-settings.js';
import { farmslotRoot } from '../projects/repo-root.js';
import { runnerHasNativeTransport } from '../runners/registry.js';

import { resolveTmuxSessionWorker, tmuxSessionExists } from './session.js';

/** Refinements run on the gateway host, in the Farmslot checkout, like the tmux terminal. */
const REFINEMENT_EXECUTION_NODE = 'local';

/** The chat name links a refinement to its item; the gateway keeps live names unique per owner. */
export function refinementNativeSessionName(sessionKey: string): string {
  return `Refine ${sessionKey}`;
}

/**
 * An explicit transport wins. Otherwise a live tmux refinement is kept, and the operator default
 * applies; a custom command or a runner without Farmslot Chat support needs the terminal.
 */
export async function resolveRefinementTransport(input: {
  requested: unknown;
  runner: string;
  runnerCommand?: string;
  liveTmux: boolean;
}): Promise<SessionTransport> {
  const { requested, runner, runnerCommand, liveTmux } = input;
  if (requested !== undefined && !isSessionTransport(requested))
    throw new GatewayMethodError('INVALID_PARAMS', 'transport must be native or tmux');
  const nativeBlocker = runnerCommand
    ? 'a custom refinement command'
    : runnerHasNativeTransport(runner)
      ? undefined
      : `runner ${runner}`;
  if (requested === 'native' && nativeBlocker)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Farmslot Chat refinement is unavailable for ${nativeBlocker}; use tmux`,
    );
  if (requested) return requested;
  if (liveTmux) return 'tmux';
  const { defaultTransport } = await readSessionTransportSettings();
  return defaultTransport === 'native' && nativeBlocker ? 'tmux' : defaultTransport;
}

/** The caller's live refinement chat for this item, if any. */
export async function findRefinementNativeSession(
  principal: Principal,
  sessionKey: string,
): Promise<RefinementNativeSession | undefined> {
  const name = refinementNativeSessionName(sessionKey);
  const { sessions } = (await nativeSessionRoute(
    Methods.NATIVE_SESSION_LIST,
    { executionNodeId: REFINEMENT_EXECUTION_NODE },
    principal,
  )) as NativeSessionListResult;
  const live = sessions.find(
    (session) => session.name === name && session.state !== 'closed' && session.state !== 'failed',
  );
  return live ? { sessionId: live.id, executionNodeId: live.executionNodeId } : undefined;
}

/** A refinement's live session: its tmux terminal when present, else the caller's chat. */
export async function withRefinementNativeStatus<
  T extends { exists: boolean; tmuxSession: string },
>(status: T, principal: Principal): Promise<T & RefinementSessionTransportStatus> {
  if (status.exists) return { ...status, transport: 'tmux' };
  const nativeSession = await findRefinementNativeSession(principal, status.tmuxSession);
  return nativeSession ? { ...status, exists: true, transport: 'native', nativeSession } : status;
}

interface RefinementNativeLaunch {
  sessionKey: string;
  runner: string;
  model?: string;
  effort?: string;
  safetyTier?: SafetyTier;
  env: Record<string, string>;
  prompt: string;
  /** Repo-relative prompt file and the markdown the refinement edits. */
  promptPath: string;
  itemFile: string;
}

/** Resumes the item's live refinement chat, or starts one seeded with the refinement prompt. */
async function openRefinementNativeSession(
  principal: Principal,
  launch: RefinementNativeLaunch,
): Promise<{ nativeSession: RefinementNativeSession; launched: boolean }> {
  const existing = await findRefinementNativeSession(principal, launch.sessionKey);
  if (existing) return { nativeSession: existing, launched: false };
  // Sandboxed (the refinement default) asks before tools run; only dangerous bypasses approval.
  const approvalMode: NativeApprovalMode = launch.safetyTier === 'dangerous' ? 'bypass' : 'ask';
  const { session } = (await nativeSessionRoute(
    Methods.NATIVE_SESSION_CREATE,
    {
      executionNodeId: REFINEMENT_EXECUTION_NODE,
      runner: launch.runner,
      cwd: farmslotRoot(),
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.effort ? { effort: launch.effort } : {}),
      approvalMode,
      name: refinementNativeSessionName(launch.sessionKey),
      env: launch.env,
    },
    principal,
  )) as { session: NativeSessionInfo };
  await nativeSessionRoute(
    Methods.NATIVE_SESSION_SEND,
    {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      commandId: randomUUID(),
      text: [
        launch.prompt.trimEnd(),
        '',
        `Refinement prompt file: ${path.resolve(farmslotRoot(), launch.promptPath)}`,
        `Item file: ${path.resolve(farmslotRoot(), launch.itemFile)}`,
      ].join('\n'),
    },
    principal,
  );
  return {
    nativeSession: { sessionId: session.id, executionNodeId: session.executionNodeId },
    launched: true,
  };
}

export interface RefinementLaunch extends RefinementNativeLaunch {
  principal: Principal;
  requested: unknown;
  /** False only prepares the prompt and reports the transport a launch would use. */
  launch: boolean;
  runnerCommand?: string;
  /** Starts the item's tmux terminal; false when it already exists. */
  launchTmux: () => Promise<boolean>;
}

export interface RefinementLaunchResult extends RefinementTransportResult {
  launched: boolean;
  attachedExisting?: true;
  tmuxWorker?: TmuxWorkerRef;
}

/** Opens (or reopens) the refinement in Farmslot Chat or its tmux terminal. */
export async function launchRefinement(input: RefinementLaunch): Promise<RefinementLaunchResult> {
  const liveTmux = input.launch && (await tmuxSessionExists(input.sessionKey));
  const transport = await resolveRefinementTransport({ ...input, liveTmux });
  if (!input.launch) return { transport, launched: false };
  if (transport === 'native') {
    const { nativeSession, launched } = await openRefinementNativeSession(input.principal, input);
    return { transport, nativeSession, launched, ...(launched ? {} : { attachedExisting: true }) };
  }
  const launched = liveTmux ? false : await input.launchTmux();
  return {
    transport,
    launched,
    ...(liveTmux ? { attachedExisting: true } : {}),
    tmuxWorker: await resolveTmuxSessionWorker(input.sessionKey),
  };
}
