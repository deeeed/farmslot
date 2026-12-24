import { parseGitHubRef } from '../integrations/github-ref.js';
import type { PrincipalRef } from '../rpc/principal.js';

import type { PRStatus } from './reviews.js';

export interface PRRef {
  repo: string;
  pr: number;
  host?: string;
}

/** What "Mine" means to one viewer. */
export interface MineScope {
  logins: string[];
  includeRunOwned: boolean;
  /** PRs the viewer explicitly took over, as `prRefKey` values. */
  adopted: string[];
  /**
   * The signed-in person, on a gateway that knows its people by GitHub account. Without it, a PR
   * any farm run created counts: such a gateway cannot tell its viewers apart.
   */
  viewer?: PrincipalRef;
}

/** The PR facts the rule reads. */
export interface MinePR {
  key: PRRef;
  author?: string;
  status?: Pick<
    PRStatus,
    'ownedFamily' | 'familyRootTicketOrPr' | 'familyCreatedBy' | 'familyRequestedBy'
  >;
}

export function prRefKey(key: PRRef): string {
  return `${(key.host ?? 'github.com').toLowerCase()}/${key.repo.toLowerCase()}#${key.pr}`;
}

export function isAdopted(scope: Pick<MineScope, 'adopted'>, key: PRRef): boolean {
  return scope.adopted.includes(prRefKey(key));
}

/** The taken-over list with one PR added or removed; the newest is last. */
export function withAdoption(adopted: readonly string[], key: PRRef, take: boolean): string[] {
  const id = prRefKey(key);
  const rest = adopted.filter((item) => item !== id);
  return take ? [...rest, id].slice(-MAX_ADOPTED_PRS) : rest;
}

/** Most PRs one identity keeps under its guard. */
export const MAX_ADOPTED_PRS = 500;

export function isAdoptedPRList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_ADOPTED_PRS &&
    value.every(
      (item) =>
        typeof item === 'string' && item.length <= 300 && /^[^\s#]+\/[^\s#]+#\d+$/.test(item),
    )
  );
}

function samePrincipal(left: PrincipalRef, right: PrincipalRef): boolean {
  return left.principalId === right.principalId && left.generation === right.generation;
}

/**
 * A farmslot run "created" the PR when its family root is a ticket or task,
 * not a PR reference. A pr-complete or review run started on someone else's
 * PR makes that PR run-owned without making it the viewer's.
 */
export function isRunCreatedPR(status: MinePR['status'], viewer?: PrincipalRef): boolean {
  if (status?.ownedFamily !== true) return false;
  // `owner/repo#123` as the root means the family started from an existing PR.
  const root = status.familyRootTicketOrPr?.trim() ?? '';
  if (root === '' || parseGitHubRef(root) !== null) return false;
  return (
    !viewer || (status.familyCreatedBy ? samePrincipal(status.familyCreatedBy, viewer) : false)
  );
}

/** The one rule for "Mine" in every client. */
export function isMineEntry(entry: MinePR, scope: MineScope): boolean {
  if (isAdopted(scope, entry.key)) return true;
  const { viewer } = scope;
  if (scope.includeRunOwned) {
    if (isRunCreatedPR(entry.status, viewer)) return true;
    if (viewer && entry.status?.familyRequestedBy?.some((person) => samePrincipal(person, viewer)))
      return true;
  }
  const author = entry.author?.trim().toLowerCase();
  return author !== undefined && author !== '' && scope.logins.includes(author);
}
