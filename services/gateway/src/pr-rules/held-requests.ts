// Review requests members made, held apart from the rule engine until a team accepts one (ADR-084).
// The rule store never sees a request that nobody accepted.
import { randomUUID } from 'node:crypto';

import type { HeldReviewStatus, PRReviewRequester, PRReviewSubmission } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { PrincipalOwner } from '../security/work-originator.js';

import { readHeldRequests, writeHeldRequests } from './held-request-file.js';

const MAX_OPEN = 10;
const MAX_PER_DAY = 30;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_DECIDED_MS = 30 * DAY_MS;

export interface HeldRequestRecord {
  id: string;
  requestedBy: PRReviewRequester;
  repo: string;
  /** GitHub's number for `repo`, because access is a person's to this repository and no other. */
  repositoryId: number;
  pr: number;
  title: string;
  headSha: string;
  note?: string;
  status: HeldReviewStatus;
  createdAt: string;
  decidedAt?: string;
  decidedByPrincipalId?: string;
}

let held: readonly HeldRequestRecord[] | undefined;

export function loadHeldRequests(): void {
  held = readHeldRequests();
}

function requests(): readonly HeldRequestRecord[] {
  if (!held)
    throw new GatewayMethodError('UNAVAILABLE', 'Review requests are not loaded on this gateway.');
  return held;
}

/** On disk first, so that nobody is told about a request a restart would lose. */
function save(next: readonly HeldRequestRecord[]): void {
  const now = Date.now();
  const kept = next.filter(
    (record) =>
      record.decidedAt === undefined || now - Date.parse(record.decidedAt) < KEEP_DECIDED_MS,
  );
  writeHeldRequests(kept);
  held = kept;
}

/** Newest first. */
export function heldRequestsOf(owner: Required<PrincipalOwner>): HeldRequestRecord[] {
  return (held ?? [])
    .filter(
      ({ requestedBy }) =>
        requestedBy.principalId === owner.ownerId &&
        requestedBy.generation === owner.ownerGeneration,
    )
    .reverse();
}

export function openHeldRequests(): HeldRequestRecord[] {
  return requests().filter((record) => record.status === 'open');
}

/** Repositories a person's requests name; the board may have dropped them. */
export function requestedRepositories(owner: Required<PrincipalOwner>): string[] {
  return heldRequestsOf(owner).map(({ repo }) => repo);
}

export function hasOpenHeldRequests(): boolean {
  return held?.some(({ status }) => status === 'open') ?? false;
}

export function openHeldRequest(id: string): HeldRequestRecord {
  const record = openHeldRequests().find((entry) => entry.id === id);
  if (!record) throw new GatewayMethodError('NOT_FOUND', 'That review request is no longer open.');
  return record;
}

/**
 * Limits apply before anything is written, and nothing here asks GitHub. Asking twice for the same
 * open PR returns the first request. Undefined when the caller has no such PR.
 */
export function addHeldRequest(
  requestedBy: PRReviewRequester,
  note: string | undefined,
  target: Pick<HeldRequestRecord, 'repo' | 'repositoryId' | 'pr' | 'title' | 'headSha'> | undefined,
): HeldRequestRecord | undefined {
  const all = requests();
  const own = heldRequestsOf({
    ownerId: requestedBy.principalId,
    ownerGeneration: requestedBy.generation,
  });
  const now = Date.now();
  const open = own.filter((record) => record.status === 'open');
  const repeated =
    target &&
    open.find((record) => record.repositoryId === target.repositoryId && record.pr === target.pr);
  if (repeated) return repeated;
  if (open.length >= MAX_OPEN)
    throw new GatewayMethodError(
      'REQUEST_LIMIT',
      `You have ${MAX_OPEN} review requests waiting. Wait until a team answers one.`,
    );
  if (own.filter((record) => now - Date.parse(record.createdAt) < DAY_MS).length >= MAX_PER_DAY)
    throw new GatewayMethodError(
      'REQUEST_LIMIT',
      `You can request ${MAX_PER_DAY} reviews in 24 hours.`,
    );
  if (!target) return undefined;
  const record: HeldRequestRecord = {
    id: randomUUID(),
    requestedBy,
    repo: target.repo,
    repositoryId: target.repositoryId,
    pr: target.pr,
    title: target.title,
    headSha: target.headSha,
    ...(note ? { note } : {}),
    status: 'open',
    createdAt: new Date(now).toISOString(),
  };
  save([...all, record]);
  return record;
}

/**
 * Marks the open requests whose submission exists. The two are stored in different files, submission
 * first, so a stop in between leaves a request that looks open although its review is on its way.
 */
export function settleAcceptedRequests(submissions: readonly PRReviewSubmission[]): void {
  const owners = new Map(
    submissions.flatMap(({ accepted, ownerId }) =>
      accepted ? [[accepted.requestId, ownerId]] : [],
    ),
  );
  for (const { id } of openHeldRequests()) {
    const ownerId = owners.get(id);
    if (ownerId) decideHeldRequest(id, 'accepted', ownerId);
  }
}

export function decideHeldRequest(
  id: string,
  status: Exclude<HeldReviewStatus, 'open'>,
  decidedByPrincipalId: string,
): void {
  const { id: openId } = openHeldRequest(id);
  const decidedAt = new Date().toISOString();
  save(
    requests().map((record) =>
      record.id === openId ? { ...record, status, decidedAt, decidedByPrincipalId } : record,
    ),
  );
}
