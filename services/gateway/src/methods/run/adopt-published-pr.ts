import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  Events,
  type EvidenceAttestationApprover,
  githubPullUrl,
  type HumanPublicationAdoptionReceipt,
  isHeldForResultDecision,
  parseGitHubPullUrl,
  pendingResultDecision,
  PipelineSteps,
  pipelineStepsForRun,
  PUBLICATION_ADOPTION_ACTION,
  type PublicationAdopter,
  type PublicationAdoptionMatch,
  type Run,
  type RunAdoptPublishedPrParams,
  type RunAdoptPublishedPrResult,
  type RunDecision,
  type RunGatePrerequisiteReason,
  sameEvidenceAttestationApprover,
} from '@farmslot/protocol';

import { loadProjectVars } from '../../core/config.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { github, type GitHubService } from '../../integrations/github-client.js';
import { findPRNumber, recordRunPRPublication } from '../../integrations/pr-linkage.js';
import { adoptedPublicationContinuationRefusals } from '../../run-completion/human-publication.js';
import { collectRunGateReadiness } from '../../run-engine/gate-prerequisites.js';
import {
  beginTerminalTeardown,
  endTerminalTeardown,
} from '../../run-engine/terminal-teardown-registry.js';
import {
  operatorCompletionCollaborators,
  routeTerminalRunTransition,
} from '../../run-lifecycle/terminal-transition.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import type { RunTransitionEffectOutcome } from '../../run-lifecycle/transition-router.js';
import { getRun, getRunWithArchived, persistRunNow } from '../../runs/store.js';
import { withRunSources } from '../../sources/runtime.js';

import type { releaseCompletedRunSlot } from './lifecycle-control.js';
import {
  comparePublishedContent,
  type PublishedContentComparison,
} from './publication-content-match.js';

interface PublishedPrFacts {
  number: number;
  html_url: string;
  state: 'open' | 'closed';
  merged_at: string | null;
  draft: boolean;
  base: { sha: string; repo: { full_name: string } };
  head: { sha: string; ref: string; repo: { full_name: string } | null };
}

export interface PublicationAdoptionDependencies {
  /** A person on a device session; required to attest a head. */
  authorizeEvidenceAttestation?: () => EvidenceAttestationApprover;
  /** That person, or a global-admin service; enough for a verified content match. */
  authorizePublicationAdoption?: () => PublicationAdopter;
  repository?: (run: Run) => Promise<string | undefined>;
  github?: GitHubService;
  discover?: typeof findPRNumber;
  readiness?: typeof collectRunGateReadiness;
  continuationRefusals?: typeof adoptedPublicationContinuationRefusals;
  continueDecision?: (run: Run, decisionId: string) => Promise<boolean>;
  releaseSlot?: typeof releaseCompletedRunSlot;
  compareContent?: typeof comparePublishedContent;
}

/**
 * Whether this hold's result was pending when the publication was adopted: created by then and
 * not resolved before it. Restart and recapture re-present the same result as a new decision
 * and supersede the old one after the adoption, keeping its stop, delivered head and findings
 * digest. A hold a replay superseded before the adoption does not count.
 */
function heldAtAdoption(run: Run, held: RunDecision, adoptedAt: string): boolean {
  if (held.payload?.kind !== 'result-decision') return false;
  const { stoppedAt, findingsDigest, delivered } = held.payload;
  return run.decisions.some(
    (decision) =>
      (decision.id === held.id ||
        (decision.resolvedAction === 'superseded' && decision.resolvedAt! >= adoptedAt)) &&
      decision.payload?.kind === 'result-decision' &&
      decision.payload.stoppedAt === stoppedAt &&
      decision.payload.findingsDigest === findingsDigest &&
      isDeepStrictEqual(decision.payload.delivered, delivered) &&
      decision.createdAt <= adoptedAt,
  );
}

/** In-flight adoption acceptances by run and result decision. */
const adoptionAcceptances = new Map<string, Promise<Run>>();

const CONTENT_MATCH_REASON = 'Published PR content matches the reviewed patch.';

function contentMismatchMessage(
  run: Run,
  prUrl: string,
  prNumber: number,
  prBranch: string,
  prHead: string,
  content: PublishedContentComparison,
): string {
  const why =
    'unavailable' in content
      ? content.unavailable
      : `differs in ${content.differingFiles.join(', ')}`;
  return (
    `PR #${prNumber} (${prBranch}) does not match the reviewed patch of run ${run.id} (${run.branch}): ${why}. ` +
    `If a person reviewed this publication, adopt its head with: farmslot run adopt-published-pr ${run.id} ` +
    `--pr ${prUrl} --head ${prHead} --attest-reviewed-publication --reason "<why this head is approved>"`
  );
}

function adoptionIdentity(run: Run): string {
  return JSON.stringify({
    generation: run.engineState?.generation ?? 0,
    archivedAt: run.archivedAt ?? null,
    project: run.project,
    branch: run.branch,
    status: run.status,
    sourcePlan: run.sourcePlan,
    sourceProvenance: run.sourceProvenance,
    gate: run.engineState?.publishGate,
    prNumber: run.prNumber,
    publications: run.prPublications,
    decisions: run.decisions,
  });
}

function assertPublicationRun(run: Run): void {
  if (
    run.readOnly ||
    !['dev', 'fix-bug'].includes(run.flowType) ||
    run.completionPolicy === 'artifact-only'
  )
    throw new Error(
      'Only writable dev or fix-bug publication runs accept human-published PR adoption',
    );
  if (!run.branch) throw new Error('Publication adoption requires the retained run branch');
  if (run.engineState?.publishGate?.publicationStatus === 'pending_publish')
    throw new Error('Reconcile the in-flight publication before adoption');
}

function assertMatchingPublication(run: Run, repository: string, number: number): void {
  const numbers = [run.prNumber, run.engineState?.publishGate?.prNumber, run.prWork?.pr.number];
  if (numbers.some((entry) => entry != null && entry > 0 && entry !== number))
    throw new Error('The run already links a different PR');
  for (const publication of run.prPublications ?? []) {
    if (
      publication.pr.repo.toLowerCase() !== repository.toLowerCase() ||
      publication.pr.number !== number
    )
      throw new Error('The run already records a different publication');
  }
  for (const link of run.links ?? []) {
    if (link.label.toLowerCase() !== 'pr') continue;
    const ref = parseGitHubPullUrl(link.url);
    if (!ref || ref.repo.toLowerCase() !== repository.toLowerCase() || ref.number !== number)
      throw new Error('The run already links a different publication repository or PR');
  }
}

/**
 * A recorded adoption answers a repeated request only for the same PR and head. A service adopts
 * by content match alone, so it never continues a run on a person's attestation.
 */
function assertSameAdoption(
  recorded: HumanPublicationAdoptionReceipt,
  ref: { repo: string; number: number },
  headSha: string | undefined,
  adopter: PublicationAdopter,
): void {
  if (
    recorded.repository.toLowerCase() !== ref.repo.toLowerCase() ||
    recorded.prNumber !== ref.number ||
    (headSha !== undefined && recorded.headSha !== headSha)
  )
    throw new Error('Conflicting human publication adoption');
  if (adopter.subjectKind === 'service' && recorded.match?.type !== 'content-match')
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'This publication was adopted on a person attestation; only a person may continue it.',
    );
}

function unavailableReadiness(error: unknown): RunGatePrerequisiteReason[] {
  return [
    {
      code: 'publication-readiness-unknown',
      prerequisite: 'lifecycle',
      message: `Readiness could not be evaluated: ${(error as Error).message}`,
    },
  ];
}

function continuationEffectRefusals(
  effects: RunTransitionEffectOutcome[],
): RunGatePrerequisiteReason[] {
  return effects
    .filter((effect) => effect.status === 'failed')
    .map((effect) => ({
      code: 'publication-continuation-effect-failed',
      prerequisite: 'lifecycle',
      message: `${effect.name}: ${effect.detail}`,
    }));
}

export async function runAdoptPublishedPr(
  params: RunAdoptPublishedPrParams,
  emit: (event: string, payload: unknown) => void,
  dependencies: PublicationAdoptionDependencies = {},
): Promise<RunAdoptPublishedPrResult> {
  // Any attestation field asks for a person's word; a plain request rests on the content match.
  const authorize: (() => PublicationAdopter) | undefined =
    params.attestReviewedPublication !== undefined || params.headSha !== undefined
      ? dependencies.authorizeEvidenceAttestation
      : dependencies.authorizePublicationAdoption;
  if (!authorize)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Publication adoption requires an authenticated person or global-admin service',
    );
  const approver = authorize();
  // Without an attestation the PR must carry the reviewed patch; with one, a person vouches for the head.
  const attested = params.attestReviewedPublication === true;
  if (attested) {
    if (!params.reason?.trim())
      throw new Error(
        'Explicit reviewed-publication attestation and a written reason are required',
      );
    if (!/^[a-f0-9]{40}$/i.test(params.headSha ?? ''))
      throw new Error('Publication adoption requires a full commit SHA');
  } else if (params.attestReviewedPublication !== undefined) {
    throw new Error('Explicit reviewed-publication attestation and a written reason are required');
  } else if (params.headSha !== undefined) {
    throw new Error('--head is only accepted with --attest-reviewed-publication');
  }
  const ref = parseGitHubPullUrl(params.prRef);
  if (!ref) throw new Error('Publication adoption requires a GitHub pull request URL');
  const headSha =
    params.attestReviewedPublication === true ? params.headSha.toLowerCase() : undefined;
  const initial = await getRunWithArchived(params.runId);
  if (!initial) throw new Error(`Run not found: ${params.runId}`);
  assertPublicationRun(initial);
  const identity = adoptionIdentity(initial);
  const previous = initial.engineState?.publishGate?.humanPublicationAdoption;
  let receipt: HumanPublicationAdoptionReceipt | undefined = previous;
  if (previous) {
    assertSameAdoption(previous, ref, headSha, approver);
  } else {
    const repository = await (
      dependencies.repository ??
      ((run) =>
        withRunSources(run, async () => (await loadProjectVars(run.project)).projectJson.ci?.repo, {
          planning: true,
        }))
    )(initial);
    if (!repository || repository.toLowerCase() !== ref.repo.toLowerCase())
      throw new Error('The PR does not match the run declared repository');
    assertMatchingPublication(initial, repository, ref.number);
    const svc = dependencies.github ?? github;
    const facts = await svc.rest<PublishedPrFacts>(
      'GET',
      `repos/${repository}/pulls/${ref.number}`,
      { force: true },
    );
    // Same repository only, base and head: a fork or another repository is never adopted. The branch
    // name may differ (a republished PR); the content match or the attestation decides.
    if (
      facts.number !== ref.number ||
      facts.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      facts.head?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      typeof facts.head.ref !== 'string' ||
      !facts.head.ref ||
      !/^[a-f0-9]{40}$/i.test(facts.head.sha) ||
      !/^[a-f0-9]{40}$/i.test(facts.base?.sha ?? '') ||
      typeof facts.draft !== 'boolean' ||
      !['open', 'closed'].includes(facts.state)
    )
      throw new Error('GitHub PR facts do not match the retained repository');
    const observedHead = facts.head.sha.toLowerCase();
    if (headSha !== undefined && headSha !== observedHead) {
      const commitItems = await svc.rest<Array<{ sha: string }>>(
        'GET',
        `repos/${repository}/pulls/${ref.number}/commits`,
        { paginate: true, force: true },
      );
      const commits = commitItems.map((c) => c.sha.toLowerCase());
      if (!commits.some((sha) => sha === headSha))
        throw new Error('The attested head is not in this PR history');
    }
    const discovered = await (dependencies.discover ?? findPRNumber)(initial, repository, {
      noRetry: true,
    });
    if (discovered && discovered !== ref.number)
      throw new Error('The retained branch discovers a different PR');
    const gate = initial.engineState?.publishGate;
    const decision = [...initial.decisions]
      .reverse()
      .find(
        (candidate) =>
          (initial.archivedAt || !candidate.resolvedAt) &&
          candidate.type === 'engine_human_gate' &&
          candidate.payload?.kind === 'ready',
      );
    const prepared = decision?.payload?.kind === 'ready' ? decision.payload.prPackage : undefined;
    // Pinned to the SHAs just read: a push after this cannot change what is compared or recorded.
    const compared = { baseSha: facts.base.sha.toLowerCase(), headSha: observedHead };
    const content = await (dependencies.compareContent ?? comparePublishedContent)(
      initial,
      prepared,
      { repository, ...compared },
      svc,
    );
    const contentMatch = !('unavailable' in content) && content.differingFiles.length === 0;
    const prUrl = githubPullUrl({ repo: repository, number: ref.number });
    if (!attested && !contentMatch)
      throw new Error(
        contentMismatchMessage(initial, prUrl, ref.number, facts.head.ref, observedHead, content),
      );
    const match: PublicationAdoptionMatch = {
      type: contentMatch ? 'content-match' : 'attested',
      runBranch: initial.branch!,
      prBranch: facts.head.ref,
      differingFiles: content.differingFiles ?? [],
      compared,
      ...('unavailable' in content ? { unavailable: content.unavailable } : {}),
    };
    let unmetPrerequisites: RunGatePrerequisiteReason[] = [];
    if (decision && !initial.archivedAt) {
      try {
        unmetPrerequisites = (
          await (dependencies.readiness ?? collectRunGateReadiness)(initial, prepared ?? null)
        ).reasons;
      } catch (error) {
        unmetPrerequisites = unavailableReadiness(error);
      }
    }
    receipt = {
      schemaVersion: 1,
      id: randomUUID(),
      runId: initial.id,
      generation: initial.engineState?.generation ?? 0,
      approver,
      reason: params.reason?.trim() || CONTENT_MATCH_REASON,
      adoptedAt: new Date().toISOString(),
      repository,
      prNumber: ref.number,
      prUrl,
      headSha: headSha ?? observedHead,
      observedHeadSha: observedHead,
      observedBranch: facts.head.ref,
      observedDraft: facts.draft,
      observedState: facts.merged_at ? 'merged' : facts.state,
      publicationStatus: facts.draft ? 'published_draft' : 'published_ready',
      match,
      ...(gate || decision
        ? {
            priorGate: {
              decisionId: decision?.id,
              packageId: gate?.packageId,
              packageHash: gate?.packageHash,
              headSha: prepared?.headSha,
              unmetPrerequisites,
            },
          }
        : {}),
    };
  }
  let completed = false;
  let acceptedResultDecisionId: string | null = null;
  let teardownSlotId: string | null = null;
  return withRunTransition<RunAdoptPublishedPrResult>(initial.id, async () => {
    const currentApprover = authorize();
    if (!sameEvidenceAttestationApprover(currentApprover, approver))
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Publication attestation caller changed during verification',
      );
    const current = await getRunWithArchived(initial.id);
    if (!current) throw new Error('Publication run became unavailable');
    const concurrent = current.engineState?.publishGate?.humanPublicationAdoption;
    if (concurrent) {
      assertSameAdoption(concurrent, ref, headSha, approver);
      receipt = concurrent;
    } else if (adoptionIdentity(current) !== identity) {
      throw new Error('Publication run changed during verification');
    }
    const currentIdentity = adoptionIdentity(current);
    const projectionRefusals: RunGatePrerequisiteReason[] = [];
    await recordRunPRPublication(current.id, receipt!.repository, receipt!.prNumber, {
      adoption: receipt!,
      assertCurrent: (run) => {
        const person = authorize();
        if (!sameEvidenceAttestationApprover(person, approver))
          throw new GatewayMethodError('AUTH_FORBIDDEN', 'Publication attestation caller changed');
        if (adoptionIdentity(run) !== currentIdentity)
          throw new Error('Publication run changed before persistence');
        assertPublicationRun(run);
        assertMatchingPublication(run, receipt!.repository, receipt!.prNumber);
      },
      onProjectionFailure: (error) =>
        projectionRefusals.push({
          code: 'publication-projection-failed',
          prerequisite: 'lifecycle',
          message: `Publication is durable but its update projection failed: ${(error as Error).message}`,
        }),
    });
    const run = (await getRunWithArchived(initial.id))!;
    const result: RunAdoptPublishedPrResult = {
      run,
      receipt: receipt!,
      archived: Boolean(run.archivedAt),
      target: { repository: receipt!.repository, prNumber: receipt!.prNumber },
      continuation: run.archivedAt ? 'archived' : 'waiting',
      refusals: projectionRefusals,
    };
    if (projectionRefusals.length) return { ...result, continuation: 'refused' };
    if (result.archived || !getRun(run.id) || run.status === 'done') return result;
    // An attested adoption is the person's acceptance of a REVIEW hold. It is
    // settled after this transition, through the result decision's own path.
    const held =
      // Receipts without a match predate content matching and were attested.
      (receipt!.match?.type ?? 'attested') === 'attested' && isHeldForResultDecision(run)
        ? pendingResultDecision(run)
        : undefined;
    // Only the hold the receipt was recorded against: same generation (a replay or
    // a new round bumps it), and that result already held at adoption time.
    if (
      held?.payload?.kind === 'result-decision' &&
      held.payload.stoppedAt === 'review' &&
      (run.engineState?.generation ?? 0) === receipt!.generation &&
      heldAtAdoption(run, held, receipt!.adoptedAt)
    ) {
      acceptedResultDecisionId = held.id;
      return result;
    }
    const continuationIdentity = adoptionIdentity(run);
    try {
      result.refusals = await (
        dependencies.continuationRefusals ?? adoptedPublicationContinuationRefusals
      )(run);
    } catch (error) {
      result.refusals = unavailableReadiness(error);
    }
    if (result.refusals.length) return { ...result, continuation: 'refused' };
    const { publishCompletedRun } = await import('./lifecycle-control.js');
    const afterReadiness = getRun(run.id);
    if (!afterReadiness || adoptionIdentity(afterReadiness) !== continuationIdentity) return result;
    // A lost engine can leave every step settled with no publication decision
    // to wake. Skipped finalization/CI are settled work, not steps to replay.
    if (
      ['reconciling', 'blocked', 'human-gating'].includes(afterReadiness.status) &&
      pipelineStepsForRun(afterReadiness).every((name) =>
        afterReadiness.steps.some(
          (step) =>
            step.name === name &&
            (step.status === 'done' ||
              (step.status === 'skipped' &&
                (name === PipelineSteps.FINALIZE || name === PipelineSteps.CI_WATCH))),
        ),
      )
    ) {
      const stepsIdentity = JSON.stringify(afterReadiness.steps);
      teardownSlotId = afterReadiness.slotId ?? null;
      if (teardownSlotId) beginTerminalTeardown(teardownSlotId);
      const transition = await routeTerminalRunTransition({
        kind: 'complete',
        runId: afterReadiness.id,
        actor: 'operator',
        settlingStatus: afterReadiness.status,
        persist: persistRunNow,
        before: [
          {
            name: 'adoption-continuation-current',
            severity: 'required',
            apply: ({ run: latest }) => {
              if (
                adoptionIdentity(latest) !== continuationIdentity ||
                JSON.stringify(latest.steps) !== stepsIdentity
              )
                throw new Error('Publication continuation changed before completion');
            },
          },
        ],
        patch: {
          status: 'done',
          error: undefined,
          completedAt: new Date().toISOString(),
          metrics: {
            ...afterReadiness.metrics,
            outcome: 'success',
            durationMs: Date.now() - Date.parse(afterReadiness.createdAt),
          },
        },
        collaborators: operatorCompletionCollaborators(publishCompletedRun),
      });
      if (!transition) return result;
      completed = true;
      return {
        ...result,
        run: transition.run,
        continuation: 'resumed' as const,
        refusals: continuationEffectRefusals(transition.effects),
      };
    }
    if (!receipt!.priorGate?.decisionId) return result;
    const resumed = await (
      dependencies.continueDecision ??
      (async (updated, decisionId) => {
        const { continueResolvedRunDecision } = await import('../run.js');
        return continueResolvedRunDecision(
          { runId: updated.id, decisionId, actionId: PUBLICATION_ADOPTION_ACTION },
          emit,
          {},
          updated.engineState?.generation ?? 0,
        );
      })
    )(run, receipt!.priorGate!.decisionId!);
    return { ...result, continuation: resumed ? 'resumed' : 'waiting' };
  })
    .then(async (result) => {
      if (acceptedResultDecisionId) {
        const decisionId = acceptedResultDecisionId;
        const adopted = receipt!;
        const { resolveResultDecision } = await import('../../run-completion/result-decision.js');
        // Concurrent identical adoptions share one settlement and its outcome.
        const key = `${initial.id}\0${decisionId}`;
        let settlement = adoptionAcceptances.get(key);
        if (!settlement) {
          settlement = resolveResultDecision(
            { runId: initial.id, decisionId, actionId: 'accept-result', reason: adopted.reason },
            {
              adoptedPublication: {
                principalId: adopted.approver.principalId,
                receiptId: adopted.id,
                generation: adopted.generation,
              },
            },
          )
            .then((run) => {
              emit(Events.RUN_UPDATED, { run });
              emit(Events.RUN_DECISION_RESOLVED, {
                runId: run.id,
                decisionId,
                actionId: 'accept-result',
              });
              return run;
            })
            .finally(() => adoptionAcceptances.delete(key));
          adoptionAcceptances.set(key, settlement);
        }
        const run = await settlement;
        return { ...result, run, continuation: 'resumed' as const };
      }
      if (!completed) return result;
      // Release can join another machine/run transition; never hold those keys here.
      const { collectCompletedRunSlotReleaseEffect } = await import('./lifecycle-control.js');
      const effects = await collectCompletedRunSlotReleaseEffect(
        result.run,
        dependencies.releaseSlot,
      );
      return {
        ...result,
        run: getRun(initial.id) ?? result.run,
        refusals: [...result.refusals, ...continuationEffectRefusals(effects)],
      };
    })
    .finally(() => {
      if (teardownSlotId) endTerminalTeardown(teardownSlotId);
    });
}
