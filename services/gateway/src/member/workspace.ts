// The member reads (ADR-084 slice 3). Each serves memory the gateway already holds, filtered for one
// person. `check-authorization-conformance.mjs` proves they reach no process, disk or GitHub call.
import type {
  HeldReviewStatus,
  MemberNodeListResult,
  MemberPR,
  MemberPRListResult,
  MemberReviewListResult,
  MemberReviewRequest,
  Principal,
  PRReviewHoldParams,
  PRReviewHoldResult,
  PRStatus,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { getNode } from '../fleet/machine-registry.js';
import type { RepositoryRef } from '../github-identity/repository-access.js';
import { peekServedPRList, prListResourceKey } from '../methods/pr/list-cache.js';
import { liveEnrollment } from '../node-enrollment/records.js';
import {
  addHeldRequest,
  type HeldRequestRecord,
  heldRequestsOf,
} from '../pr-rules/held-requests.js';
import { isAdminPrincipal } from '../security/authorization.js';

import { type MemberReader, memberReader, principalOwner } from './readers.js';

const boardKey = prListResourceKey();
/** The whole farm's list, which the collector refreshes for administrators and members alike. */
export const BOARD_QUERY_ID = boardKey.family === 'upstream' ? boardKey.queryId : '';

export function boardRows(): readonly PRStatus[] {
  return peekServedPRList(BOARD_QUERY_ID)?.prs ?? [];
}

export function boardRow(repo: string, pr: number): PRStatus | undefined {
  const name = repo.toLowerCase();
  return boardRows().find((row) => row.pr === pr && row.repo.toLowerCase() === name);
}

/** The PR a request was made for, and not one with the same number under a reused name. */
export function requestedRow(record: HeldRequestRecord): PRStatus | undefined {
  const row = boardRow(record.repo, record.pr);
  return row?.repositoryId === record.repositoryId ? row : undefined;
}

function memberRow(row: PRStatus, mine: boolean): MemberPR {
  // Named one by one: a new field of the farm's list must not reach members by itself.
  return {
    pr: row.pr,
    repo: row.repo,
    title: row.title,
    author: row.author,
    headRef: row.headRef,
    headSha: row.headSha,
    prState: row.prState,
    checkSummary: row.checkSummary,
    reviewDecision: row.reviewDecision,
    mergeConflict: row.mergeConflict,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    mine,
  };
}

function canSee(reader: MemberReader | undefined, repository: RepositoryRef): boolean {
  return reader?.github !== undefined && reader.access.canRead(repository, reader.github.userId);
}

function acceptedPRs(requests: readonly HeldRequestRecord[]): Set<string> {
  const accepted: HeldReviewStatus = 'accepted';
  return new Set(
    requests
      .filter((request) => request.status === accepted)
      .map((request) => `${request.repo.toLowerCase()}#${request.pr}`),
  );
}

function boardFor(
  reader: MemberReader | undefined,
  requests: readonly HeldRequestRecord[],
  everything: boolean,
): MemberPRListResult {
  const board = peekServedPRList(BOARD_QUERY_ID);
  const rows = board?.prs ?? [];
  const accepted = acceptedPRs(requests);
  const github = reader?.github;
  const login = github && (reader.access.login(github.userId) ?? github.login).toLowerCase();
  const prs = rows
    .filter((row) => everything || canSee(reader, row))
    .map((row) =>
      memberRow(
        row,
        (login !== undefined && row.author?.toLowerCase() === login) ||
          accepted.has(`${row.repo.toLowerCase()}#${row.pr}`),
      ),
    );
  const checking =
    github !== undefined &&
    (!board || rows.some((row) => !reader?.access.wasAsked(row.repo, github.userId)));
  return {
    prs,
    stale: board?.observation?.error !== undefined,
    access: everything
      ? 'ready'
      : github === undefined
        ? 'not-linked'
        : checking
          ? 'checking'
          : 'ready',
  };
}

export function ownRequest(record: HeldRequestRecord): MemberReviewRequest {
  return {
    id: record.id,
    repo: record.repo,
    pr: record.pr,
    title: record.title,
    headSha: record.headSha,
    ...(record.note === undefined ? {} : { note: record.note }),
    status: record.status,
    createdAt: record.createdAt,
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
  };
}

function nodesOf(reader: MemberReader | undefined): MemberNodeListResult {
  return {
    nodes: [...(reader?.machines ?? [])].sort().map((machine) => {
      const enrollment = liveEnrollment({ machine });
      return {
        machine,
        online: getNode(machine) !== undefined,
        ...(enrollment && enrollment.state !== 'active' ? { waiting: true as const } : {}),
      };
    }),
  };
}

/** What this member can see now, compared to decide whether they need a notice. */
export function memberWorkspaceFingerprint(reader: MemberReader): string {
  const requests = heldRequestsOf(reader.owner);
  return JSON.stringify([
    boardFor(reader, requests, false),
    requests.filter((request) => canSee(reader, request)).map(ownRequest),
    nodesOf(reader),
  ]);
}

/** A read that differs from the last notice means that notice no longer describes the client. */
function noteRead(reader: MemberReader | undefined): void {
  if (reader && reader.announced !== memberWorkspaceFingerprint(reader))
    reader.announced = undefined;
}

export function memberPRList(principal: Principal): MemberPRListResult {
  const reader = memberReader(principal);
  noteRead(reader);
  return boardFor(reader, heldRequestsOf(principalOwner(principal)), isAdminPrincipal(principal));
}

/** A request names a repository and a title, so it follows the same access as the board. */
export function memberReviewList(principal: Principal): MemberReviewListResult {
  const reader = memberReader(principal);
  noteRead(reader);
  const everything = isAdminPrincipal(principal);
  return {
    requests: heldRequestsOf(principalOwner(principal))
      .filter((request) => everything || canSee(reader, request))
      .map(ownRequest),
  };
}

export function memberNodeList(principal: Principal): MemberNodeListResult {
  const reader = memberReader(principal);
  noteRead(reader);
  return nodesOf(reader);
}

/** Holds a request for a PR the caller can see. No rule, queue or GitHub call sees it from here. */
export function holdReview(principal: Principal, params: PRReviewHoldParams): PRReviewHoldResult {
  const reader = memberReader(principal);
  if (!reader?.github)
    throw new GatewayMethodError(
      'GITHUB_ACCOUNT_REQUIRED',
      'Only a member with a linked GitHub account can request a review here.',
    );
  const { github, access, owner } = reader;
  const row = boardRow(params.repo, params.pr);
  const record = addHeldRequest(
    {
      principalId: owner.ownerId,
      generation: owner.ownerGeneration,
      login: access.login(github.userId) ?? github.login,
    },
    params.note?.trim(),
    // One answer for "no such PR" and "not yours to see": the difference would reveal private PRs.
    row?.headSha && row.repositoryId && row.prState === 'OPEN' && canSee(reader, row)
      ? {
          repo: row.repo,
          repositoryId: row.repositoryId,
          pr: row.pr,
          title: row.title,
          headSha: row.headSha,
        }
      : undefined,
  );
  if (!record)
    throw new GatewayMethodError('NOT_FOUND', 'That pull request is not open on your board.');
  return { request: ownRequest(record) };
}
