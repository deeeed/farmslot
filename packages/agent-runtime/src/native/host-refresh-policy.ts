import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { nativeSupervisorEnvironment } from './manager/startup-launch.js';
import type { NativeHostRefreshOptions } from './host-drain-rehydrate.js';
import { type HostIdentity, requestHost } from './ipc.js';
import { readJournalOwner } from './journal-owner.js';

/**
 * Says which idle live sessions of a host on another runtime must keep it running, as a
 * reason per session id. A service that knows its sessions' callers sets one; without it, a
 * client refreshes only a host whose runners have all stopped.
 */
export type NativeHostRefreshPolicy = (
  sessions: NativeSessionInfo[],
) => Promise<ReadonlyMap<string, string>>;

export const requestRefreshPolicies = new AsyncLocalStorage<NativeHostRefreshPolicy>();

/**
 * Runs a request under its caller's own refresh policy: an execution node gets the gateway's
 * release list with each launch, so the policy belongs to that launch, not to the client.
 */
export function withNativeHostRefreshPolicy<T>(
  policy: NativeHostRefreshPolicy,
  run: () => Promise<T>,
): Promise<T> {
  return requestRefreshPolicies.run(policy, run);
}

/**
 * A node's policy for one launch: it may stop only its owner's sessions that the gateway's run
 * census released. Any other live session keeps the host. A session released when the list was
 * sent and claimed by a run before the stop is still stopped; a launch that waited for another
 * refresh is refused rather than use its older list.
 */
export function releasedSessionsPolicy(
  owner: string,
  released: ReadonlySet<string>,
): NativeHostRefreshPolicy {
  return async (sessions) =>
    new Map(
      sessions.flatMap((session): [string, string][] =>
        session.ownerPrincipalId !== owner
          ? [[session.id, 'another owner']]
          : released.has(session.id)
            ? []
            : [[session.id, 'not released by the gateway']],
      ),
    );
}

/**
 * An execution node stops idle runners only under a host's idle-runner fence, and at most this
 * many, so a launch that refreshes its host normally finishes within its gateway's timeout.
 */
export interface NativeIdleStopLimits {
  maxRunners: number;
}

/** The policy a refresh runs under, and whether it is one launch's own. */
export interface RefreshScope extends NativeHostRefreshOptions {
  policy?: NativeHostRefreshPolicy;
  perLaunch: boolean;
}

/** A launch waited for another refresh; its release list may no longer match the runs. */
export const STALE_RELEASE_LIST =
  'another refresh ran while this launch waited: retry with a fresh list';

/** List every session on `host` whose runner process is still live, across all journal owners. */
export async function listLiveSessionsOfHost(
  root: string,
  host: HostIdentity,
  journalOwners: Map<string, string>,
): Promise<NativeSessionInfo[]> {
  const directory = join(root, 'sessions');
  const names = existsSync(directory)
    ? (await readdir(directory)).filter((name) => name.endsWith('.journal'))
    : [];
  const present = new Set(names);
  for (const name of journalOwners.keys()) if (!present.has(name)) journalOwners.delete(name);
  for (const name of names)
    if (!journalOwners.has(name)) {
      const owner = await readJournalOwner(join(directory, name));
      if (owner) journalOwners.set(name, owner);
    }
  const live: NativeSessionInfo[] = [];
  for (const owner of new Set(names.map((name) => journalOwners.get(name))))
    if (owner)
      for (const session of await requestHost<NativeSessionInfo[]>(host, { method: 'list', owner }))
        if (!session.processStopped) live.push(session);
  return live;
}

/** Start a detached supervisor for `root`; its host replays the journals, then listens. */
export function spawnDetachedSupervisor(
  callerUrl: string,
  root: string,
  executionNodeId: string,
): ChildProcess {
  const running = fileURLToPath(callerUrl);
  const source = running.endsWith('.ts') || existsSync(running.replace(/\.js$/, '.ts'));
  const entry = fileURLToPath(new URL(`./supervisor.${source ? 'ts' : 'js'}`, callerUrl));
  const args = source ? ['--import', import.meta.resolve('tsx'), entry, root] : [entry, root];
  const log = openSync(join(root, 'host.log'), 'a', 0o600);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', log, log],
    env: nativeSupervisorEnvironment(process.env, executionNodeId),
  });
  closeSync(log);
  child.unref();
  return child;
}
