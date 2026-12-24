import { resolve } from 'node:path';

import {
  type AcceptedReviewRequest,
  assertMonitoredPRIdentity,
  assertPRReviewRequest,
  assertPRSourceAccount,
  assertPRTeamConfig,
  assertPRTriggerRuleConfig,
  Events,
  Methods,
  type MonitoredPRIdentity,
  type PRReviewRequest,
  type PRReviewSubmission,
  type PRTeamProfile,
  type Run,
  type RunRereviewLatestHeadResult,
} from '@farmslot/protocol';

import { initPRQueueAdmission } from '../backlog/pr-admission.js';
import { GatewayMethodError } from '../core/method-error.js';
import { farmslotRoot } from '../fleet/state.js';
import { verifyPRSourceAccountChange } from '../pr-monitoring/github-account.js';
import type { PRMonitoringService } from '../pr-monitoring/service.js';
import { PRReviewDispatcher } from '../pr-rules/dispatch.js';
import { collectPRRuleSources } from '../pr-rules/github-sources.js';
import {
  hasOpenHeldRequests,
  loadHeldRequests,
  settleAcceptedRequests,
} from '../pr-rules/held-requests.js';
import { importPRProject } from '../pr-rules/project-import.js';
import { buildRereviewRequest } from '../pr-rules/rereview-request.js';
import { PRRuleService } from '../pr-rules/service.js';
import { PRSourceCheckpoints } from '../pr-rules/source-checkpoints.js';
import { PRRuleStore, type PRRuleStoreData } from '../pr-rules/store.js';
import { setDirectPublicationAuthority } from '../review-publication/direct.js';
import { supervisedPublicationOwner } from '../review-publication/supervision.js';
import { getRunWithArchived } from '../runs/store.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { ownerAdminAuthority } from '../security/authorization.js';
import { isAdminSupervisor } from '../security/native-worker-owner.js';
import {
  assertNoClientOwnerFields,
  currentSessionOriginator,
  runPrincipalOwner,
  runWithPrincipalOwner,
} from '../security/work-originator.js';

let service: PRRuleService | undefined;
let dispatcher: PRReviewDispatcher | undefined;

export function initPRRuleDispatch(
  auth: GatewayAuthRuntime,
  publish: (ownerId: string, event: string, payload: unknown) => void,
  poll: boolean,
): void {
  if (!service) throw new Error('PR rules must be initialized before dispatch');
  dispatcher?.stop();
  const rules = service;
  dispatcher = new PRReviewDispatcher(
    rules.store,
    rules,
    ownerAdminAuthority(auth),
    () => {
      rules.notifyChanges();
    },
    undefined,
    (id, generation) => {
      const principal = auth.resolver.resolvePrincipalId(id, generation);
      return !principal.ok && principal.reason === 'generation_mismatch';
    },
  );
  initPRQueueAdmission('review', dispatcher);
  if (poll) dispatcher.start();
}

export async function initPRRules(
  auth: GatewayAuthRuntime,
  publish: (ownerId: string, event: string, payload: unknown) => void,
  poll: boolean,
  monitors: PRMonitoringService,
): Promise<PRRuleService> {
  service?.stop();
  const store = await PRRuleStore.load(resolve(farmslotRoot(), '.pr-rules.json'));
  loadHeldRequests();
  // Ordinary reads are refused while a review workspace is being cleaned up; starting must not be.
  if (hasOpenHeldRequests()) settleAcceptedRequests(store.snapshotForRetention().submissions ?? []);
  const checkpoints = await PRSourceCheckpoints.load(
    resolve(farmslotRoot(), '.pr-source-checkpoints.json'),
  );
  const isOwnerAdmin = ownerAdminAuthority(auth);
  service = new PRRuleService(
    store,
    isOwnerAdmin,
    // Clients read the rules through prRules.list when the store publishes its `pr-automation`
    // resource change, and only for a commit that changed the file. No event carries the list.
    () => {
      if (poll) dispatcher?.wake();
    },
    (team, rule) => collectPRRuleSources(team, rule, checkpoints),
    undefined,
    monitors,
    undefined,
    checkpoints,
    (run) => {
      const owner = runPrincipalOwner(run);
      if (owner)
        runWithPrincipalOwner(owner, () => publish(owner.ownerId, Events.RUN_UPDATED, { run }));
    },
    (id) => {
      auth.store.ensureFresh();
      const principal = auth.store.findPrincipal(id);
      return principal ? (principal.generation ?? 0) : undefined;
    },
  );
  setDirectPublicationAuthority({
    teams: (ownerId) => store.list(ownerId).teams,
    authorize: (ownerId, generation) => {
      if (!isOwnerAdmin(ownerId, generation))
        throw new Error('Publication owner no longer has automation authority');
    },
  });
  if (poll) service.start();
  return service;
}

/**
 * Publish a review the moment its run completes; the scheduled sweep stays the retry. Never
 * throws: the service records a failure on the run, and a later sweep or retry picks it up.
 */
export function publishCompletedReview(runId: string): void {
  if (!service) return;
  void service.publishCompletedReview(runId).catch((error: unknown) => {
    console.warn(
      `[review-publication] run ${runId.slice(0, 8)} immediate publish failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

/** Existing file watcher integration. Never reinitializes schedulers or publication owners. */
export async function reloadPRRulesFromFile(): Promise<void> {
  if (!service) throw new Error('PR rules are not initialized');
  if (await service.store.reloadFromFile()) service.notifyChanges();
}

/**
 * PRs with a live review intent across every owner, for the dashboard list.
 * Scheduler-style access to the store: the list itself is not principal-scoped.
 */
/** Retention must defer until the durable intake store is loaded. */
export function reviewWorkspacePendingPRs(): MonitoredPRIdentity[] | undefined {
  return service ? listActiveReviewPRs(service.store.snapshotForRetention()) : undefined;
}

export function listActiveReviewPRs(
  snapshot: PRRuleStoreData | undefined = service?.store.snapshot(),
): MonitoredPRIdentity[] {
  if (!snapshot) return [];
  const live = new Set(['held', 'needs-configuration', 'queued', 'running']);
  return snapshot.intents.filter((intent) => live.has(intent.status)).map((intent) => intent.pr);
}

/**
 * Review-intake fallback for "Re-review on latest head": submit a continuity
 * round for the run's PR through the normal review queue.
 */
export async function submitRereviewRequest(
  run: Run,
  fallbackRepo: string | undefined,
  headSha: string,
): Promise<Pick<RunRereviewLatestHeadResult, 'submission' | 'intent' | 'schedulerError'>> {
  if (!service) throw new Error('PR rules are not initialized');
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal') throw new Error('An authenticated principal is required');
  const ownerId = originator.principalId;
  const request = buildRereviewRequest(run, service.store.list(ownerId).teams, ownerId, {
    fallbackRepo,
    headSha,
  });
  assertPRReviewRequest(request);
  const submission = await service.submit(ownerId, request);
  dispatcher?.wake();
  return {
    submission,
    intent: service.store.list(ownerId).intents.find((item) => item.id === submission.intentId),
    schedulerError: service.schedulerError,
  };
}

export function teamsOf(ownerId: string): PRTeamProfile[] {
  if (!service) throw new Error('PR rules are not initialized');
  return service.store.list(ownerId).teams;
}

export function allSubmissions(): PRReviewSubmission[] {
  if (!service) throw new Error('PR rules are not initialized');
  return service.store.snapshot((data) => data.submissions ?? []);
}

/** The normal submission of a member's request, which the gateway alone marks as accepted. */
export async function submitAcceptedReview(
  ownerId: string,
  request: PRReviewRequest,
  accepted: AcceptedReviewRequest,
): Promise<{ submission: PRReviewSubmission }> {
  if (!service) throw new Error('PR rules are not initialized');
  assertPRReviewRequest(request);
  const submission = await service.submit(ownerId, request, accepted);
  dispatcher?.wake();
  return { submission };
}

export async function prRulesMethod(method: string, value: unknown): Promise<unknown> {
  if (!service) throw new Error('PR rules are not initialized');
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal') throw new Error('An authenticated principal is required');
  const ownerId = originator.principalId;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Parameters must be an object');
  const p = value as Record<string, unknown>;
  assertNoClientOwnerFields(p);
  if (method === Methods.PR_RULE_PROJECT_IMPORT) {
    assertPRSourceAccount(p.account);
    if (typeof p.url !== 'string') throw new Error('A Project/view URL is required');
    return importPRProject(ownerId, { account: p.account, url: p.url });
  }
  if (method === Methods.PR_REVIEW_PUBLISH) {
    const runId = p.runId;
    if (typeof runId !== 'string' || !runId.trim()) throw new Error('runId is required');
    const rules = service;
    const supervised = supervisedPublicationOwner(
      await getRunWithArchived(runId),
      ownerId,
      isAdminSupervisor(),
    );
    if (supervised)
      return {
        receipt: await runWithPrincipalOwner(supervised, () =>
          rules.publishReview(supervised.ownerId, runId, true),
        ),
      };
    return { receipt: await rules.publishReview(ownerId, runId, true) };
  }
  if (method === Methods.PR_REVIEW_REQUEST) {
    assertPRReviewRequest(p.request);
    const submission = await service.submit(ownerId, p.request);
    dispatcher?.wake();
    return {
      submission,
      intent: service.store.list(ownerId).intents.find((item) => item.id === submission.intentId),
      schedulerError: service.schedulerError,
    };
  }
  if (method === Methods.PR_RULES_LIST)
    return {
      ...service.list(ownerId),
      schedulerError: service.schedulerError ?? dispatcher?.error,
    };
  if (p.id !== undefined && (typeof p.id !== 'string' || !p.id))
    throw new Error('id must be a non-empty string');
  if (
    p.revision !== undefined &&
    (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1)
  )
    throw new Error('revision must be a positive integer');
  const id = p.id as string | undefined;
  const revision = p.revision as number | undefined;
  if (method === Methods.PR_TEAM_SAVE) {
    assertPRTeamConfig(p.config);
    const config = p.config;
    const previous = id ? service.store.team(id, ownerId).config.account : undefined;
    await verifyPRSourceAccountChange(config.account, ownerId, previous);
    return { team: await service.saveTeam(ownerId, p.config, id, revision) };
  }
  if (method === Methods.PR_RULE_SAVE) {
    assertPRTriggerRuleConfig(p.config);
    return { rule: await service.saveRule(ownerId, p.config, id, revision) };
  }
  if (!id) throw new Error('id is required');
  if (method === Methods.PR_RULE_ACTION_ACKNOWLEDGE) {
    await service.acknowledgeAction(ownerId, id);
    return { ok: true };
  }
  if (method === Methods.PR_REVIEW_REQUEST_CANCEL) {
    if (revision === undefined) throw new Error('revision is required');
    const submission = await service.cancelSubmission(ownerId, id, revision);
    dispatcher?.wake();
    return {
      submission,
      intent: service.store.list(ownerId).intents.find((item) => item.id === submission.intentId),
    };
  }
  if (method === Methods.PR_REVIEW_REQUEST_GET) {
    try {
      const submission = service.store.submission(id, ownerId);
      return {
        submission,
        intent: service.store.list(ownerId).intents.find((item) => item.id === submission.intentId),
        schedulerError: service.schedulerError,
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'Review request not found')
        throw new GatewayMethodError('NOT_FOUND', error.message);
      throw error;
    }
  }
  if (method === Methods.PR_REVIEW_ACCEPT || method === Methods.PR_REVIEW_DEFER) {
    const intent = service.store.list(ownerId).intents.find((item) => item.id === id);
    if (!intent) throw new Error('Review intent not found');
    if (method === Methods.PR_REVIEW_ACCEPT) {
      for (const source of intent.contributions.filter((entry) => entry.eligible)) {
        if (source.submissionId !== undefined)
          await service.refreshSubmission(ownerId, source.submissionId);
        else {
          const observed = await service.refreshTarget(ownerId, source.ruleId, intent.pr);
          if (!observed.complete)
            throw new Error(
              `Review source observations are incomplete: ${observed.sourceErrors.join('; ')}`,
            );
        }
      }
    }
    await service.decideReview(
      ownerId,
      id,
      method === Methods.PR_REVIEW_ACCEPT ? 'accept' : 'defer',
    );
    dispatcher?.wake();
    return { intent: service.store.list(ownerId).intents.find((item) => item.id === id) };
  }
  if (method === Methods.PR_RULE_PREVIEW) {
    if (p.pr !== undefined) assertMonitoredPRIdentity(p.pr);
    return { preview: await service.preview(ownerId, id, p.pr) };
  }
  if (method === Methods.PR_RULE_SCAN) return { preview: await service.scan(ownerId, id) };
  if (method === Methods.PR_RULE_SET_ENABLED) {
    if (revision === undefined || typeof p.enabled !== 'boolean' || typeof p.backfill !== 'boolean')
      throw new Error('revision, enabled and backfill are required');
    return { rule: await service.enable(ownerId, id, revision, p.enabled, p.backfill) };
  }
  throw new Error('Unknown PR rule method');
}
