// Tells each connected member that their own workspace changed, and nothing else: no row, repository
// or count. The member then reads it through the filtered methods (ADR-084).
import { Events } from '@farmslot/protocol';

import { notifyPRListInterest } from '../methods/pr/list-cache.js';
import { resourceRevisions } from '../resources/revisions.js';
import type { GatewayAuthRuntime } from '../security/auth.js';

import {
  addMemberConnection,
  hasMemberReaders,
  memberReaders,
  refreshMemberMachines,
} from './readers.js';
import { BOARD_QUERY_ID, boardRows, memberWorkspaceFingerprint } from './workspace.js';

/** Access also ends by time alone, which no event reports. */
const PASS_MS = 60_000;
/** Node health changes arrive in bursts. */
const COALESCE_MS = 250;

type Send = (event: string, owner?: { ownerId: string; ownerGeneration: number }) => void;

let send: Send = () => {};
let pending: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | undefined;
let again = false;

function announceChanges(): void {
  for (const reader of memberReaders()) {
    const current = memberWorkspaceFingerprint(reader);
    if (reader.announced === current) continue;
    reader.announced = current;
    send(Events.MEMBER_WORKSPACE_UPDATED, reader.owner);
  }
}

async function runPass(): Promise<void> {
  refreshMemberMachines();
  announceChanges();
  const repos = [...new Set(boardRows().map((row) => row.repo))];
  const users = new Map(
    [...new Set(memberReaders().map((reader) => reader.access))].map((access) => [
      access,
      memberReaders().flatMap((reader) =>
        reader.access === access && reader.github ? [reader.github.userId] : [],
      ),
    ]),
  );
  await Promise.all([...users].map(([access, userIds]) => access.refresh(repos, userIds)));
  announceChanges();
}

/** One pass at a time; a change during one starts another. */
export function checkMemberWorkspaces(): Promise<void> {
  if (!hasMemberReaders()) return Promise.resolve();
  again = running !== undefined;
  running ??= (async () => {
    do {
      again = false;
      await runPass();
    } while (again);
  })()
    .catch((error: unknown) => {
      // Members keep what they were told; access still runs out by its own time.
      console.error(
        `[member] workspace check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
    .finally(() => {
      running = undefined;
    });
  return running;
}

function checkSoon(): void {
  if (pending || !hasMemberReaders()) return;
  pending = setTimeout(() => {
    pending = undefined;
    void checkMemberWorkspaces();
  }, COALESCE_MS);
  pending.unref();
}

/** A member counts as a board reader from the moment they connect, so the collector wakes. */
export function memberConnected(
  runtime: GatewayAuthRuntime,
  connection: object,
  principal: Parameters<typeof addMemberConnection>[2],
): void {
  if (!addMemberConnection(runtime, connection, principal)) return;
  notifyPRListInterest();
  checkSoon();
}

/** A request was made or decided: its member and the administrators read their lists again. */
export function heldRequestsChanged(): void {
  announceChanges();
  send(Events.PR_REVIEW_HELD_UPDATED);
}

export function startMemberNotices(sender: Send, passMs = PASS_MS): () => void {
  send = sender;
  const unsubscribe = resourceRevisions.subscribe(({ changes }) => {
    if (
      changes.some(
        ({ key }) =>
          key.family === 'node' || (key.family === 'upstream' && key.queryId === BOARD_QUERY_ID),
      )
    )
      checkSoon();
  });
  const timer = setInterval(() => void checkMemberWorkspaces(), passMs);
  timer.unref();
  return () => {
    unsubscribe();
    clearInterval(timer);
    clearTimeout(pending);
    pending = undefined;
    send = () => {};
  };
}
