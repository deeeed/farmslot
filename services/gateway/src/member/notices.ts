// Tells each connected member that their own workspace changed, and nothing else: no row, repository
// or count. The member then reads it through the filtered methods (ADR-084).
import { Events } from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import type { AccessWanted, RepositoryAccess } from '../github-identity/repository-access.js';
import { notifyPRListInterest } from '../methods/pr/list-cache.js';
import { liveEnrollment } from '../node-enrollment/records.js';
import { hasOpenHeldRequests, requestedRepositories } from '../pr-rules/held-requests.js';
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
let pendingHeld: ReturnType<typeof setTimeout> | undefined;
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
  const board = boardRows().map((row) => row.repo);
  const wanted = new Map<RepositoryAccess, AccessWanted[]>();
  for (const { access, github, owner } of memberReaders()) {
    if (!github) continue;
    // A request stays in "My requests" after its PR leaves the board, so its repository is asked too.
    const repos = [...new Set([...board, ...requestedRepositories(owner)])];
    wanted.set(access, [...(wanted.get(access) ?? []), { userId: github.userId, repos }]);
  }
  await Promise.all([...wanted].map(([access, people]) => access.refresh(people)));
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

/** What an owner can accept depends on their teams and the board, and both change under the list. */
function heldListChangedSoon(): void {
  if (pendingHeld || !hasOpenHeldRequests()) return;
  pendingHeld = setTimeout(() => {
    pendingHeld = undefined;
    send(Events.PR_REVIEW_HELD_UPDATED);
  }, COALESCE_MS);
  pendingHeld.unref();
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

/** Whether each approved machine was connected when administrators were last told. */
const enrolledOnline = new Map<string, boolean>();

/** Most node changes are health readings; this looks up only the machines that changed. */
function enrolledMachinesChanged(machines: readonly string[]): void {
  let changed = false;
  for (const machine of machines) {
    if (!liveEnrollment({ machine })) {
      enrolledOnline.delete(machine);
      continue;
    }
    const online = getNode(machine) !== undefined;
    changed ||= enrolledOnline.get(machine) !== online;
    enrolledOnline.set(machine, online);
  }
  if (changed) send(Events.NODE_ENROLLMENT_UPDATED);
}

/** A machine joined, waits, was answered or left. */
export function nodeEnrollmentsChanged(): void {
  refreshMemberMachines();
  announceChanges();
  send(Events.NODE_ENROLLMENT_UPDATED);
}

export function startMemberNotices(sender: Send, passMs = PASS_MS): () => void {
  send = sender;
  const unsubscribe = resourceRevisions.subscribe(({ changes }) => {
    const board = changes.some(
      ({ key }) => key.family === 'upstream' && key.queryId === BOARD_QUERY_ID,
    );
    const nodes = changes.some(({ key }) => key.family === 'node');
    enrolledMachinesChanged(
      changes.flatMap(({ key }) => (key.family === 'node' && 'nodeId' in key ? [key.nodeId] : [])),
    );
    if (board || nodes) checkSoon();
    if (board || changes.some(({ key }) => key.family === 'pr-automation')) heldListChangedSoon();
  });
  const timer = setInterval(() => void checkMemberWorkspaces(), passMs);
  timer.unref();
  return () => {
    unsubscribe();
    clearInterval(timer);
    clearTimeout(pending);
    clearTimeout(pendingHeld);
    pending = undefined;
    pendingHeld = undefined;
    send = () => {};
  };
}
