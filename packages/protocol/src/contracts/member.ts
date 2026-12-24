// What a gateway member reads (ADR-084 slice 3): narrow rows that name no slot, worker, run or other
// person's work. The gateway filters them by the member's own repository access on GitHub.
import { isRecord } from '../recipe/common.js';
import type { PrincipalRef } from '../rpc/principal.js';

import type { PRStatus } from './reviews.js';

/** One pull request on a member's board. */
export interface MemberPR extends Pick<
  PRStatus,
  | 'pr'
  | 'repo'
  | 'title'
  | 'author'
  | 'headRef'
  | 'headSha'
  | 'prState'
  | 'checkSummary'
  | 'reviewDecision'
  | 'mergeConflict'
  | 'createdAt'
  | 'updatedAt'
> {
  /** The viewer wrote it, or a team accepted the viewer's review request for it. */
  mine: boolean;
}

export interface MemberPRListResult {
  prs: MemberPR[];
  /** GitHub did not complete the gateway's last read of the board. */
  stale: boolean;
  /**
   * `checking` while GitHub has not yet said which repositories the viewer may read, and
   * `not-linked` for a person without a GitHub account. Neither says which repositories exist.
   */
  access: 'ready' | 'checking' | 'not-linked';
}

/** Whose request a team accepted. The gateway derives it; no client may send it. */
export interface PRReviewRequester extends PrincipalRef {
  /** The GitHub login at the time of the request. */
  login: string;
}

export type HeldReviewStatus = 'open' | 'accepted' | 'declined';

/** A member's own review request. It reaches no rule or queue before a team accepts it. */
export interface MemberReviewRequest {
  id: string;
  repo: string;
  pr: number;
  title: string;
  /** The PR's head commit when the member asked. */
  headSha: string;
  note?: string;
  status: HeldReviewStatus;
  createdAt: string;
  decidedAt?: string;
}

export interface MemberReviewListResult {
  requests: MemberReviewRequest[];
}

export interface PRReviewHoldParams {
  repo: string;
  pr: number;
  note?: string;
}

export interface PRReviewHoldResult {
  request: MemberReviewRequest;
}

export interface MemberNode {
  machine: string;
  online: boolean;
  /** Set while the machine waits: it opens no chat before an administrator approves it. */
  waiting?: true;
}

export interface MemberNodeListResult {
  nodes: MemberNode[];
}

/** A team of the caller that reviews the requested repository, at the revision being accepted. */
export interface HeldReviewTeam {
  id: string;
  name: string;
  revision: number;
}

/** An open request as somebody who can accept it sees it. */
export interface HeldReviewRequest extends MemberReviewRequest {
  requestedBy: PRReviewRequester;
  /** The PR's head commit now; absent when the board no longer lists the PR. */
  currentHeadSha?: string;
  teams: HeldReviewTeam[];
}

export interface PRReviewHeldListResult {
  requests: HeldReviewRequest[];
}

export interface PRReviewHeldAcceptParams {
  id: string;
  teamId: string;
  /** What the owner saw. A newer commit or team revision refuses the acceptance. */
  teamRevision: number;
  headSha: string;
  /** Gives the member's note to the reviewer. Off, the note reaches no worker. */
  includeNote: boolean;
}

export interface PRReviewHeldDeclineParams {
  id: string;
}

/** The acceptance a submission carries, checked again at each refresh and before dispatch. */
export interface AcceptedReviewRequest {
  requestId: string;
  requestedBy: PRReviewRequester;
  headSha: string;
  teamRevision: number;
  /** Present only when the owner included it. */
  note?: string;
}

export const REVIEW_NOTE_MAX_LENGTH = 1000;

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function nonEmptyText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maximum;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isPRReviewHoldParams(value: unknown): value is PRReviewHoldParams {
  return (
    isRecord(value) &&
    onlyKeys(value, ['repo', 'pr', 'note']) &&
    nonEmptyText(value.repo, 200) &&
    /^[^\s/]+\/[^\s/]+$/u.test(value.repo) &&
    positiveInteger(value.pr) &&
    (value.note === undefined ||
      (typeof value.note === 'string' && value.note.length <= REVIEW_NOTE_MAX_LENGTH))
  );
}

export function isPRReviewHeldAcceptParams(value: unknown): value is PRReviewHeldAcceptParams {
  return (
    isRecord(value) &&
    onlyKeys(value, ['id', 'teamId', 'teamRevision', 'headSha', 'includeNote']) &&
    nonEmptyText(value.id, 100) &&
    nonEmptyText(value.teamId, 100) &&
    positiveInteger(value.teamRevision) &&
    nonEmptyText(value.headSha, 100) &&
    typeof value.includeNote === 'boolean'
  );
}

export function isPRReviewHeldDeclineParams(value: unknown): value is PRReviewHeldDeclineParams {
  return isRecord(value) && onlyKeys(value, ['id']) && nonEmptyText(value.id, 100);
}
