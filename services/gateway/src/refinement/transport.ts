// Farmslot Chat (native) refinement sessions shared by roadmap and backlog, and the transport choice
// between them and the tmux refinement terminal.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  isSessionTransport,
  Methods,
  type NativeApprovalMode,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type Principal,
  type RefinementNativeSession,
  type RefinementSessionTransportStatus,
  type RefinementTransportResult,
  type SafetyTier,
  type SessionTransport,
  type TmuxWorkerRef,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { GatewayMethodError } from '../core/method-error.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { readSessionTransportSettings } from '../methods/session-transport-settings.js';
import { farmslotRoot } from '../projects/repo-root.js';
import { atomicWriteTextFile } from '../run-engine/diff-artifact-utils.js';
import { runnerHasNativeTransport } from '../runners/registry.js';
import { localNativeOwner, ownsLocalNativeProfile } from '../security/native-owner.js';
import { isStandaloneAdmin } from '../security/native-standalone.js';

import { resolveTmuxSessionWorker, tmuxSessionExists } from './session.js';

/** Refinements run on the gateway host, in the Farmslot checkout, like the tmux terminal. */
const REFINEMENT_EXECUTION_NODE = 'local';

/**
 * Whether the caller can run a chat on the gateway host: an admin through the configured local
 * native owner, anyone else as that owner. Without one, refinement stays on tmux.
 */
export function canRunRefinementChat(principal: Principal): boolean {
  const owner = refinementChatOwner(principal);
  return Boolean(owner) && ownsLocalNativeProfile(owner ?? '');
}

/** The native owner the caller's local chats run under, as the native routes resolve it. */
function refinementChatOwner(principal: Principal): string | undefined {
  return isStandaloneAdmin(principal) ? localNativeOwner() : principal.id;
}

/**
 * An explicit transport wins. Otherwise a live tmux refinement is kept, and the operator default
 * applies. A custom command, a runner without Farmslot Chat support, the full-auto tier (which
 * has no chat approval mode) or a gateway without a chat owner needs the terminal.
 */
export async function resolveRefinementTransport(input: {
  requested: unknown;
  runner: string;
  runnerCommand?: string;
  safetyTier?: SafetyTier;
  chatAvailable: boolean;
  liveTmux: boolean;
}): Promise<SessionTransport> {
  const { requested, runner, runnerCommand, liveTmux } = input;
  if (requested !== undefined && !isSessionTransport(requested))
    throw new GatewayMethodError('INVALID_PARAMS', 'transport must be native or tmux');
  const nativeBlocker = runnerCommand
    ? 'a custom refinement command'
    : !runnerHasNativeTransport(runner)
      ? `runner ${runner}`
      : input.safetyTier === 'full-auto'
        ? 'the full-auto safety tier'
        : input.chatAvailable
          ? undefined
          : 'a gateway without a native session owner';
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

type RefinementChatLinks = Record<string, RefinementNativeSession>;

function linksPath(): string {
  return path.join(
    path.dirname(currentFarmPaths('gateway').state.capabilityStore),
    'refinement-chats.json',
  );
}

/** Keyed by the chat owner, so admins sharing the configured owner continue the same chat. */
function linkKey(principal: Principal, sessionKey: string): string {
  return `${refinementChatOwner(principal)}/${sessionKey}`;
}

async function readLinks(): Promise<RefinementChatLinks> {
  try {
    return JSON.parse(await readFile(linksPath(), 'utf8')) as RefinementChatLinks;
  } catch (error) {
    // No refinement chat has been started on this gateway yet.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** The caller's live refinement chat for this item, if any. */
export async function findRefinementNativeSession(
  principal: Principal,
  sessionKey: string,
): Promise<RefinementNativeSession | undefined> {
  const link = (await readLinks())[linkKey(principal, sessionKey)];
  if (!link) return undefined;
  try {
    const { session } = (await nativeSessionRoute(
      Methods.NATIVE_SESSION_READ,
      { ...link, limit: 1 },
      principal,
    )) as NativeSessionReadResult;
    return session.state === 'closed' || session.state === 'failed' ? undefined : link;
  } catch (error) {
    // The linked chat was archived or removed; the next launch starts a new one.
    if (error instanceof GatewayMethodError && error.code === 'NOT_FOUND') return undefined;
    throw error;
  }
}

/** A refinement's live session: its tmux terminal when present, else the caller's chat. */
export async function withRefinementNativeStatus<
  T extends { exists: boolean; tmuxSession: string },
>(status: T, principal: Principal): Promise<T & RefinementSessionTransportStatus> {
  if (status.exists) return { ...status, transport: 'tmux' };
  if (!canRunRefinementChat(principal)) return status;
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
const linkLocks = new Map<string, Promise<unknown>>();

/** One launch per item and caller at a time, so two clicks never start two chats. */
async function withLinkLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = linkLocks.get(key) ?? Promise.resolve();
  const run = previous.then(action, action);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  linkLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (linkLocks.get(key) === tail) linkLocks.delete(key);
  }
}

async function openRefinementNativeSession(
  principal: Principal,
  launch: RefinementNativeLaunch,
): Promise<{ nativeSession: RefinementNativeSession; launched: boolean }> {
  return withLinkLock(linkKey(principal, launch.sessionKey), () =>
    startOrReopenRefinementChat(principal, launch),
  );
}

async function startOrReopenRefinementChat(
  principal: Principal,
  launch: RefinementNativeLaunch,
): Promise<{ nativeSession: RefinementNativeSession; launched: boolean }> {
  const existing = await findRefinementNativeSession(principal, launch.sessionKey);
  if (existing) return { nativeSession: existing, launched: false };
  // Sandboxed (the refinement default) asks before tools run; dangerous bypasses approval.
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
  // Linked only once seeded: a chat whose prompt never arrived is not reopened as the refinement.
  const nativeSession = { sessionId: session.id, executionNodeId: session.executionNodeId };
  const links = await readLinks();
  links[linkKey(principal, launch.sessionKey)] = nativeSession;
  await mkdir(path.dirname(linksPath()), { recursive: true });
  await atomicWriteTextFile(linksPath(), JSON.stringify(links, null, 2) + '\n');
  return { nativeSession, launched: true };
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
  const transport = await resolveRefinementTransport({
    ...input,
    chatAvailable: canRunRefinementChat(input.principal),
    liveTmux,
  });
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
