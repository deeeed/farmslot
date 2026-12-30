// What the gateway keeps watching for native chats, started once at boot.
import { type EventFrame, providerAccountsChangedKeys } from '@farmslot/protocol';

import type { GatewayAuthRuntime } from '../security/auth.js';
import { ownerAdminAuthority } from '../security/authorization.js';

import { setPrListReaders } from './session-prs.js';
import { watchNativeSessionTasks } from './session-task.js';
import { noteAccountSample, startNativeSessionWatches } from './session-watches-route.js';

export function startNativeControl(
  runtime: GatewayAuthRuntime,
  broadcast: (frame: EventFrame, ownerId: string, ownerGeneration: number) => void,
): void {
  // A native session names its owner by id alone, which is always the original identity.
  startNativeSessionWatches(runtime, undefined, (event, payload, ownerId) =>
    broadcast({ type: 'event', event, payload }, ownerId, 0),
  );
  // As for a member's board: only an administrator reads every repository's PRs.
  const readsEverything = ownerAdminAuthority(runtime);
  setPrListReaders((ownerId) => readsEverything(ownerId, 0));
  watchNativeSessionTasks();
}

/** A machine's account sample changed: its readers refresh, and its limited chats are checked. */
export function accountSampleChanged(
  machine: string,
  revisions: { advance(key: ReturnType<typeof providerAccountsChangedKeys>[number]): unknown },
): void {
  for (const key of providerAccountsChangedKeys(machine)) revisions.advance(key);
  noteAccountSample(machine);
}
