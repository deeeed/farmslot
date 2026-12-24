// Accepting and declining members' review requests (ADR-084). Acceptance files a normal submission
// under the team owner, for the commit and team revision the owner saw.
import {
  type AcceptedReviewRequest,
  type HeldReviewRequest,
  type HeldReviewTeam,
  isPRReviewHeldAcceptParams,
  isPRReviewHeldDeclineParams,
  Methods,
  type PRReviewHeldListResult,
  type PRReviewRequest,
  type PRTeamProfile,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { heldRequestsChanged } from '../member/notices.js';
import { ownRequest, requestedRow } from '../member/workspace.js';
import {
  decideHeldRequest,
  type HeldRequestRecord,
  openHeldRequest,
  openHeldRequests,
  settleAcceptedRequests,
} from '../pr-rules/held-requests.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { allSubmissions, submitAcceptedReview, teamsOf } from './pr-rules.js';

/** Requests being accepted now: two owners must not both start the same review. */
const accepting = new Set<string>();

function reviewingTeams(teams: readonly PRTeamProfile[], repo: string): HeldReviewTeam[] {
  return teams
    .filter(
      ({ config }) =>
        config.account.host.toLowerCase() === 'github.com' &&
        config.repositories.some((policy) => policy.repo.toLowerCase() === repo.toLowerCase()),
    )
    .map(({ id, config, revision }) => ({ id, name: config.name, revision }));
}

function presented(record: HeldRequestRecord, teams: readonly PRTeamProfile[]): HeldReviewRequest {
  const currentHeadSha = requestedRow(record)?.headSha;
  return {
    ...ownRequest(record),
    requestedBy: record.requestedBy,
    ...(currentHeadSha ? { currentHeadSha } : {}),
    teams: reviewingTeams(teams, record.repo),
  };
}

function stale(message: string): GatewayMethodError {
  return new GatewayMethodError('REVIEW_REQUEST_CHANGED', message);
}

async function accept(ownerId: string, value: unknown, auth: GatewayAuthRuntime) {
  if (!isPRReviewHeldAcceptParams(value))
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'prReview.held.accept takes id, teamId, teamRevision, headSha and includeNote.',
    );
  const record = openHeldRequest(value.id);
  const { requestedBy } = record;
  if (!auth.resolver.resolvePrincipalId(requestedBy.principalId, requestedBy.generation).ok)
    throw stale(`${requestedBy.login} no longer has access to this gateway.`);
  const team = reviewingTeams(teamsOf(ownerId), record.repo).find(({ id }) => id === value.teamId);
  if (!team)
    throw new GatewayMethodError(
      'NOT_FOUND',
      'None of your teams with that id reviews this repository.',
    );
  if (team.revision !== value.teamRevision)
    throw stale('The team policy changed. Check it, then accept again.');
  if (requestedRow(record)?.headSha !== value.headSha)
    throw stale('The pull request has a newer commit. Check it, then accept again.');
  if (accepting.has(record.id)) throw stale('Somebody is already accepting this request.');
  accepting.add(record.id);
  try {
    const request: PRReviewRequest = {
      teamId: team.id,
      pr: { host: 'github.com', repo: record.repo, number: record.pr },
      idempotencyKey: `held:${record.id}`,
      autoStart: true,
      source: { client: 'member-request', reference: record.id, requester: requestedBy.login },
    };
    const accepted: AcceptedReviewRequest = {
      requestId: record.id,
      requestedBy,
      headSha: value.headSha,
      teamRevision: team.revision,
      ...(value.includeNote && record.note ? { note: record.note } : {}),
    };
    const result = await submitAcceptedReview(ownerId, request, accepted);
    settleAcceptedRequests(allSubmissions());
    heldRequestsChanged();
    return result;
  } finally {
    accepting.delete(record.id);
  }
}

export async function prReviewHeldMethod(
  method: string,
  value: unknown,
  auth: GatewayAuthRuntime,
): Promise<unknown> {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal') throw new Error('An authenticated principal is required');
  const ownerId = originator.principalId;
  settleAcceptedRequests(allSubmissions());
  if (method === Methods.PR_REVIEW_HELD_ACCEPT) return accept(ownerId, value, auth);
  if (method === Methods.PR_REVIEW_HELD_DECLINE) {
    if (!isPRReviewHeldDeclineParams(value))
      throw new GatewayMethodError('INVALID_PARAMS', 'prReview.held.decline takes id.');
    if (accepting.has(value.id)) throw stale('Somebody is already accepting this request.');
    decideHeldRequest(value.id, 'declined', ownerId);
    heldRequestsChanged();
    return { ok: true };
  }
  const teams = teamsOf(ownerId);
  return {
    requests: openHeldRequests().map((record) => presented(record, teams)),
  } satisfies PRReviewHeldListResult;
}
