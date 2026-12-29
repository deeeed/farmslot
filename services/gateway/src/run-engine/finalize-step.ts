import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  adoptedPublicationTarget,
  completesWithoutPublication,
  Events,
  PipelineSteps,
  type PublicationTarget,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import { farmslotRoot, getProjectField, loadSlotVars } from '../core/config.js';
import { execLocal, execOnSlot, isLocal } from '../core/exec.js';
import { markRunSlotHeld } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { SSH_CONNECT_SHELL_OPTIONS } from '../core/ssh-options.js';
import { shellQuote } from '../core/tmux.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeExecArgv } from '../fleet/node-rpc.js';
import { loadFleetStatus } from '../fleet/state.js';
import { verifyAdoptedPostPrCreateHead } from '../host-services/post-pr-create-hook.js';
import { github } from '../integrations/github-client.js';
import { assertCommitSignatures } from '../run-completion/commit-signatures.js';
import { assertEvidenceAttestationReceipt } from '../run-completion/evidence-attestation.js';
import {
  assertReadyGatePackageInputsCurrent,
  extractAndPersistSessionCost,
  publicationStatusForRun,
  publishCompletionPackage,
} from '../run-completion/orchestrator.js';
import {
  assertPublicationRemoteHead,
  BRANCH_PUBLICATION_FLOWS,
} from '../run-completion/publication-push.js';
import {
  assertLiveHeadMatchesPackage,
  packageChangedError,
  readyGateCurrentDescription,
  verifyReadyGatePackageHash,
  verifyReadyGateSelectedEvidenceFiles,
} from '../run-completion/ready-gate-package.js';
import { rerequestChangesRequestedReviewers } from '../run-completion/review-rerequest.js';
import { recordGradedOutputOnSlot, recordPrHead } from '../run-traces/output.js';
import { workspaceSessionUsageArgv } from '../runners/native-session-usage-command.js';
import { getRunnerSessionUsageProvider } from '../runners/registry.js';
import { resolveRunnerSessionForRun } from '../runners/session-process.js';
import {
  commitRunPublication,
  getRun,
  persistRunNow,
  updateRun,
  updateRunStep,
} from '../runs/store.js';
import { isNoCodeTerminalDisposition } from '../tasks/worker-signals.js';

import { assertFinalizeGateReady } from './deterministic-gate-read.js';
import {
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  assertPublicationReviewPolicySatisfied,
  CLOSE_AS_SHIPPED_ACTION,
  validatePackageApprovalSelection,
} from './gate-policy.js';
import { assertAcceptedFindingsCurrent, assertRunGateReady } from './gate-prerequisites.js';
import { assertPublicationFinalization } from './publication-finalization.js';
import { requiresPublicationApproval } from './publication-policy.js';
import { runSupersededSince } from './run-generation.js';
import { dropRunPrLink as defaultDropRunPrLink } from './run-links.js';
import { createSubStepCollector } from './sub-step-collector.js';

interface StepIO {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
}

type BroadcastFn = (event: string, payload: unknown) => void;
type LoadedProjectVars = { projectJson: Parameters<typeof getProjectField>[0] };

export interface FinalizeStepContext {
  assertGatePrerequisites?: import('./gate-prerequisites.js').GatePrerequisiteAssertion;
  broadcastFn: BroadcastFn;
  latestResolvedHumanGateDecision: (
    decisions: RunDecision[],
    approvalOnly?: boolean,
  ) => RunDecision | undefined;
  loadProjectVarsOrNull: (
    project: string,
    context: string,
    runId?: string,
  ) => Promise<LoadedProjectVars | null>;
  readPreparedPackage: (current: Run) => Promise<ReadyGatePrPackage | undefined>;
  refreshRunLinks: (runId: string) => Promise<void>;
  /** Defaults to the real link drop; injected only by tests that observe it. */
  dropRunPrLink?: (runId: string) => Promise<void>;
  /** Retry backoff for the merged-PR proof reads; tests set it to 0. */
  probeRetryDelayMs?: number;
  stepPartialIO: Map<string, StepIO>;
}

const S = PipelineSteps;

/** One retry before a person is involved; a GitHub 5xx is usually momentary. */
const PROBE_RETRY_DELAY_MS = 1_000;

/**
 * Records on the Ready gate decision the title and body publication posted, so
 * the card shows what went out rather than the reviewed description. A
 * publication that posted nothing (already published) leaves the record as is.
 */
interface PublishedDescriptionPersistence {
  assertCurrent: (run: Run) => void;
}

export function recordPublishedDescription(
  runId: string,
  decisionId: string,
  published: Pick<ReadyGatePrPackage, 'draftTitle' | 'draftBody'>,
  publishedAt: string,
  persistence: PublishedDescriptionPersistence,
): Promise<Run>;
export function recordPublishedDescription(
  runId: string,
  decisionId: string | undefined,
  published: Pick<ReadyGatePrPackage, 'draftTitle' | 'draftBody'> | undefined,
  publishedAt?: string,
): void;
export function recordPublishedDescription(
  runId: string,
  decisionId: string | undefined,
  published: Pick<ReadyGatePrPackage, 'draftTitle' | 'draftBody'> | undefined,
  publishedAt = new Date().toISOString(),
  persistence?: PublishedDescriptionPersistence,
): void | Promise<Run> {
  if (!decisionId || !published) {
    if (persistence) throw new Error('Published description requires a decision and delivery');
    return;
  }
  const decisions = (run: Run) =>
    run.decisions.map((decision) => {
      const payload = decision.payload as ReadyGatePayload | undefined;
      if (decision.id !== decisionId || payload?.kind !== 'ready' || !payload.prPackage) {
        return decision;
      }
      const currentDescription = readyGateCurrentDescription(
        payload.prPackage,
        published,
        publishedAt,
      );
      return { ...decision, payload: { ...payload, currentDescription } };
    });
  if (persistence)
    return commitRunPublication(
      runId,
      (run) => {
        if (!run.prNumber) throw new Error('Published run lost its PR identity');
        return {
          prNumber: run.prNumber,
          links: run.links,
          prPublications: run.prPublications,
          decisions: decisions(run),
        };
      },
      persistence.assertCurrent,
    );
  const run = getRun(runId);
  if (run) updateRun(runId, { decisions: decisions(run) });
}

export async function executeFinalizeStep(
  runId: string,
  context: FinalizeStepContext,
): Promise<StepIO> {
  const {
    broadcastFn,
    latestResolvedHumanGateDecision,
    loadProjectVarsOrNull,
    readPreparedPackage,
    refreshRunLinks,
    dropRunPrLink,
    probeRetryDelayMs,
    stepPartialIO,
  } = context;
  let current = getRun(runId)!;
  const generation = current.engineState?.generation ?? 0;
  if (!current.slotId) throw new Error('No slot assigned');
  const noCodeDisposition = isNoCodeTerminalDisposition(current.metrics.disposition);
  const artifactOnly = completesWithoutPublication(current);
  const publicationApprovalGate = requiresPublicationApproval(current);
  // A continuation is not approval: refuse before any finalization effect, keeping the worker.
  assertPublicationFinalization(current, 'finalize');
  const adoption = current.engineState?.publishGate?.humanPublicationAdoption;
  if (adoption) {
    const { assertAdoptedPublicationContinuation } =
      await import('../run-completion/human-publication.js');
    await assertAdoptedPublicationContinuation(current);
  }
  if (!publicationApprovalGate)
    await assertFinalizeGateReady(current, context.assertGatePrerequisites ?? assertRunGateReady);
  if (runSupersededSince(getRun(runId), generation))
    throw new Error('Finalization was superseded during gate validation');
  const inputs: Record<string, unknown> = {
    slotId: current.slotId,
    flowType: current.flowType,
    noCodeDisposition,
  };

  // Sub-step collector + emitter — gives UI per-phase feedback during what
  // would otherwise be a multi-minute "Finalizing…" with no progress signal.
  // Mirrors the write-task / prepare patterns; each substep updates
  // step.detail in place so the slot view reflects current activity.
  const collector = createSubStepCollector();
  const emitWithBroadcast = (event: string, payload: unknown) => {
    collector.emit(event, payload);
    const p = payload as { name?: string; detail?: string } | undefined;
    if (p?.name) {
      const outputs: Record<string, unknown> = { subSteps: collector.snapshot() };
      updateRunStep(runId, S.FINALIZE, { detail: p.detail || p.name, outputs });
      stepPartialIO.set(runId, { inputs, outputs });
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    }
  };

  // 0. Capture session metrics while the gate-held worker may still be alive.
  emitWithBroadcast('substep', {
    name: 'session-metrics',
    detail: 'Reading worker session usage',
  });
  let session: Record<string, unknown> | undefined;
  try {
    const vars = await loadSlotVars(current.slotId);
    if (getRunnerSessionUsageProvider(current.metrics.runner)?.recoverSessions) {
      const usage = await extractAndPersistSessionCost(runId);
      session = {
        cost_usd: usage.costUsd,
        total_tokens: usage.totalTokens,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_read: usage.cacheRead,
        cache_creation: usage.cacheCreation,
        turns: usage.turns,
      };
    } else {
      const runner = current.metrics.runner;
      const resolved = runner && current ? await resolveRunnerSessionForRun(current, vars) : null;
      let runnerSessionPath = resolved?.runnerSessionPath ?? current.metrics.runnerSessionPath;
      if (resolved && runnerSessionPath) {
        updateRun(runId, {
          metrics: {
            ...current.metrics,
            runnerSessionPath,
            runnerSessionId: resolved.runnerSessionId,
          },
        });
      }
      const usageEnv = runnerSessionPath
        ? `RUNNER_SESSION_PATH='${runnerSessionPath.replace(/'/g, `'\\''`)}' RUNNER_SESSION_RUNNER='${(runner ?? '').replace(/'/g, `'\\''`)}' `
        : '';
      const cmd = `${usageEnv}bash "${farmslotRoot()}/scripts/session-usage.sh" '${current.slotId}' total 2>/dev/null`;
      const result = usesNodeLink(vars.machine)
        ? await nodeExecArgv(
            vars.machine,
            workspaceSessionUsageArgv({
              repo: vars.remoteRepo,
              slotId: current.slotId,
              runner,
              sessionPath: runnerSessionPath,
            }),
            undefined,
            { timeout: 15_000, maxBuffer: 64 * 1024 },
          )
        : isLocal(vars.host, vars.machine)
          ? await execLocal(cmd, { timeout: 15000 })
          : await execLocal(`ssh ${SSH_CONNECT_SHELL_OPTIONS} ${vars.sshTarget} "${cmd}"`, {
              timeout: 15000,
            });
      if (result.stdout.trim()) {
        const metricsLines = result.stdout.trim().split('\n');
        session = Object.fromEntries(
          metricsLines.filter(Boolean).map((line) => {
            const [k, ...rest] = line.split('=');
            return [k, rest.join('=')];
          }),
        );
        const costRaw = session.cost_usd ?? session.costUsd;
        const cost = costRaw ? Number(costRaw) : current.metrics.costEstimate;
        const latestMetrics = getRun(runId)?.metrics ?? current.metrics;
        updateRun(runId, {
          metrics: { ...latestMetrics, costEstimate: cost, sessionUsageScope: 'session-total' },
        });
      }
    }
  } catch (err) {
    console.warn(
      `[run-engine] session metrics capture failed (non-fatal): ${(err as Error).message}`,
    );
  }

  // 1. Keep gate-held worker sessions warm through ci-watch so CI follow-ups
  // (inline fix, chained pr-complete / update-branch) can reuse the same
  // context. Tear down only on terminal failure (teardownGateHeldAgentsIfNeeded),
  // slotRelease when the family ends, or operator cancel — not at FINALIZE.
  if (publicationApprovalGate) {
    emitWithBroadcast('substep', {
      name: 'agent-keep-warm',
      detail: 'Keeping worker session warm through ci-watch',
    });
  }

  // 2. Restore slot lifecycle — may be stuck in 'review-gate' if gateway crashed mid human-gate
  emitWithBroadcast('substep', {
    name: 'slot-lifecycle',
    detail: noCodeDisposition
      ? 'Releasing slot (no-code)'
      : artifactOnly
        ? `Leaving slot to its release (${current.completionPolicy})`
        : 'Holding slot for ci-watch',
  });
  try {
    if (noCodeDisposition) {
      const { releaseCompletedRunSlot } = await import('./method-ports.js');
      await releaseCompletedRunSlot(current);
    } else if (!artifactOnly) {
      // ci-watch never watches a run that does not publish (no PR); its skip defers the release.
      await markRunSlotHeld(current.slotId, current.id, 'ci-watch');
    }
    broadcastFn(Events.FLEET_UPDATED, {
      fleet: await loadFleetStatus(true, false, { newest: true }),
    });
  } catch (err) {
    // Finalize continues so run completion is not lost, but slot lifecycle
    // drift is operator-actionable and must be logged.
    console.warn(
      `[run-engine] finalize slot hold failed for ${runId.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
    );
  }

  // 3. Save session metrics to task folder as artifact
  emitWithBroadcast('substep', {
    name: 'save-session-metrics',
    detail: 'Writing artifacts/session-metrics.json',
  });
  let metricsSavedToTask = false;
  if (current.taskFile) {
    try {
      const artifactsDir = path.join(path.dirname(current.taskFile), 'artifacts');
      await mkdir(artifactsDir, { recursive: true });
      const metricsData = {
        runId: current.id,
        flowType: current.flowType,
        project: current.project,
        slotId: current.slotId,
        model: current.metrics.model,
        runner: current.metrics.runner,
        costEstimate: current.metrics.costEstimate,
        totalDurationMs: Date.now() - new Date(current.createdAt).getTime(),
        nudgeCount: current.metrics.nudgeCount,
        session: session ?? null,
        capturedAt: new Date().toISOString(),
      };
      const metricsPath = path.join(artifactsDir, 'session-metrics.json');
      await writeFile(metricsPath, JSON.stringify(metricsData, null, 2));
      metricsSavedToTask = true;
      console.log(`[run-engine] session metrics saved to ${metricsPath}`);
    } catch (err) {
      console.warn(`[run-engine] metrics save failed (non-fatal): ${(err as Error).message}`);
    }
  }

  // 4. Publish approved local-first package for fix-bug. This is the
  // first point where public PR mutation is allowed.
  const pv = await loadProjectVarsOrNull(current.project, 'run step', current.id);
  const ciRepo =
    adoptedPublicationTarget(current)?.repository ??
    (pv ? getProjectField(pv.projectJson, 'ci.repo') || null : null);
  const gateDecision = latestResolvedHumanGateDecision(current.decisions, publicationApprovalGate);
  const resolvedAction = gateDecision?.resolvedAction;
  let publicationStatus = publicationStatusForRun(current);
  let publicationTarget: PublicationTarget | undefined =
    current.engineState?.publishGate?.publicationTarget;
  let publishedPrNumber: number | null = current.prNumber ?? null;
  let publishPackageHash: string | undefined;
  let publishBodyPostProcessed = false;
  let publishedHeadSha: string | undefined;
  let publishedBranch = current.branch;
  if (adoption) {
    // The external publication is complete. Do not approve or republish the older package.
    emitWithBroadcast('substep', {
      name: 'human-publication-adopted',
      detail: `Using attested PR #${adoption.prNumber}`,
    });
    publishedPrNumber = adoption.prNumber;
    publicationStatus = adoption.publicationStatus;
  } else if (publicationApprovalGate && resolvedAction === CLOSE_AS_SHIPPED_ACTION) {
    // Work already merged out-of-band: link the merged PR and skip publication
    // entirely — package-hash/HEAD verification would rightly fail here, and
    // there is nothing left to publish.
    emitWithBroadcast('substep', {
      name: 'close-as-shipped',
      detail: 'Branch already merged — linking PR and skipping publication',
    });
    // Only a proved shipment is claimed as published. Without ci.repo there is
    // nothing to prove it against, so a saved number stays a link and never
    // becomes a publication claim.
    publishedPrNumber = null;
    if (ciRepo) {
      const { findMergedPRNumber, mergedLinkIsStale, persistRunPrNumber } =
        await import('../integrations/pr-linkage.js');
      const packageHeadSha = (await readPreparedPackage(current))?.headSha;
      // A saved prNumber is not proof. An earlier gate persists the probe's
      // answer and never replaces it, so the field can name a PR that merged
      // an older head while the branch has moved on — closing against it would
      // record the run as shipped work that the merged PR does not contain.
      // The link is re-proved here against the head being closed, exactly as
      // the gate and publishCompletionPackage prove theirs.
      // An unreachable probe is unknown, not "nothing shipped": it refuses here
      // so the run stays retryable rather than settling on a guess. The refusal
      // is RUN_GATE_NOT_READY, not an ordinary failure: an ordinary error fails
      // finalize, and terminal cleanup can then release the slot this run needs
      // to replay, while adoption still refuses a run whose saved number names
      // a different PR. This is the same hold the inherited-acceptance
      // publication prerequisite uses (orchestrator.ts, step 3).
      //
      // A 5xx or a dropped connection is the common real failure here, so the
      // read is retried once before a person is involved at all. The retry
      // instruction is in the message, not only in `userAction`: the message is
      // what becomes the run's error and the decision card's description, so
      // leaving it out is what would strand the run with no visible way back.
      const probeOrHold = async <T>(probe: () => Promise<T>): Promise<T> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await probe();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (attempt === 0) {
              console.warn(
                `[run-engine] run ${runId.slice(0, 8)} — merged-PR proof read failed, retrying once: ${message}`,
              );
              await delay(probeRetryDelayMs ?? PROBE_RETRY_DELAY_MS);
              continue;
            }
            throw new GatewayMethodError(
              'RUN_GATE_NOT_READY',
              `The merged-PR link for this package could not be proved: ${message}. Restore GitHub access, then replay the finalize step on this run; its slot, checkout and prepared package are preserved.`,
              {
                details: {
                  prNumber: current.prNumber ?? null,
                  headSha: packageHeadSha ?? null,
                  retry: { method: 'run.replayStep', stepName: 'finalize' },
                },
                userAction:
                  'Restore GitHub access, then replay the finalize step on this run. Its checkout and package are preserved.',
              },
            );
          }
        }
      };
      publishedPrNumber = await probeOrHold(() =>
        findMergedPRNumber(current, ciRepo, packageHeadSha, { onProbeError: 'throw' }),
      );
      if (publishedPrNumber && publishedPrNumber !== current.prNumber)
        await persistRunPrNumber(current.id, publishedPrNumber);
      if (
        !publishedPrNumber &&
        (await probeOrHold(() => mergedLinkIsStale(current, ciRepo, packageHeadSha)))
      ) {
        // Nothing proved a shipment and the saved number names a merged PR this
        // package did not ship. Clearing it is what makes the run adoptable:
        // adopt-published-pr refuses while a different number is linked.
        emitWithBroadcast('substep', {
          name: 'close-as-shipped',
          detail: `Clearing unproven link to PR #${current.prNumber} before completing`,
        });
        updateRun(runId, { prNumber: undefined });
        // The number alone is not the whole link: adopt-published-pr also
        // refuses a run whose links still name another PR.
        await (dropRunPrLink ?? defaultDropRunPrLink)(runId);
      }
    }
    if (publishedPrNumber) {
      // Only claim publication when a PR is actually linked; the zero-ahead
      // variant (no discoverable PR) completes without publication linkage.
      publicationStatus = 'published_ready';
      updateRun(runId, {
        engineState: {
          ...getRun(runId)!.engineState,
          publishGate: {
            ...getRun(runId)!.engineState?.publishGate,
            publicationStatus,
          },
        },
      });
    } else {
      emitWithBroadcast('substep', {
        name: 'close-as-shipped',
        detail: 'No PR link found — completing without publication linkage',
      });
    }
  } else if (publicationApprovalGate) {
    assertPublicationFinalization(current, 'finalize');
    emitWithBroadcast('substep', {
      name: 'validate-approved-package',
      detail: 'Validating approved package + review policy',
    });
    const preparedPackage = await readPreparedPackage(current);
    if (!preparedPackage) throw new Error('Approved PR package snapshot missing');
    verifyReadyGatePackageHash(preparedPackage);
    validatePackageApprovalSelection(preparedPackage, gateDecision);
    assertEvidenceAttestationReceipt(current, gateDecision, preparedPackage);
    if (resolvedAction !== APPROVE_PUBLISH_UNRESOLVED_ACTION) {
      assertPublicationReviewPolicySatisfied(current, preparedPackage);
    }
    const approvedHash = current.engineState?.publishGate?.approvedPackageHash;
    if (approvedHash && approvedHash !== preparedPackage.packageHash) {
      throw packageChangedError(
        runId,
        `approved hash ${approvedHash} but package is ${preparedPackage.packageHash}`,
      );
    }
    if (!preparedPackage.headSha || !current.slotId) {
      throw new Error('Approved PR package must be linked to a slot HEAD SHA');
    }
    emitWithBroadcast('substep', {
      name: 'verify-head',
      detail: `Verifying slot HEAD matches approved ${preparedPackage.headSha.slice(0, 8)}`,
    });
    const vars = await loadSlotVars(current.slotId);
    const head = (
      await execOnSlot(vars, `git -C ${shellQuote(vars.remoteRepo)} rev-parse HEAD 2>/dev/null`, {
        timeout: 15_000,
      })
    ).stdout.trim();
    const postPrHookState = current.engineState?.publishGate?.postPrCreateHook;
    let headMatchesApprovedOrAdopted = head === preparedPackage.headSha;
    if (
      !headMatchesApprovedOrAdopted &&
      postPrHookState?.approvedHeadSha === preparedPackage.headSha &&
      preparedPackage.branch &&
      ((postPrHookState.status === 'completed' &&
        postPrHookState.adoptedHeadSha &&
        head === postPrHookState.adoptedHeadSha) ||
        (postPrHookState.status === 'pending' && postPrHookState.prNumber !== undefined))
    ) {
      const verified = await verifyAdoptedPostPrCreateHead(
        vars,
        preparedPackage.branch,
        preparedPackage.headSha,
        {
          expectedHead:
            postPrHookState.status === 'completed' ? postPrHookState.adoptedHeadSha : head,
          verifySignatures: (slotVars, baseRef, headRef) =>
            assertCommitSignatures(slotVars, baseRef, headRef),
        },
      );
      if (verified.adopted) {
        headMatchesApprovedOrAdopted = true;
        if (postPrHookState.status === 'pending') {
          // Recheck run ownership after the async Git/signature probes before mutating state.
          const fresh = getRun(runId);
          if (!fresh || runSupersededSince(fresh, generation) || fresh.slotId !== current.slotId) {
            throw new Error('Finalization was superseded during post_pr_create head verification');
          }
          const freshHookState = fresh.engineState?.publishGate?.postPrCreateHook;
          if (
            freshHookState?.status === 'pending' &&
            freshHookState.prNumber === postPrHookState.prNumber &&
            freshHookState.approvedHeadSha === preparedPackage.headSha
          ) {
            const reconciled = updateRun(runId, {
              engineState: {
                ...fresh.engineState,
                publishGate: {
                  ...fresh.engineState?.publishGate,
                  postPrCreateHook: {
                    ...freshHookState,
                    status: 'completed',
                    completedAt: new Date().toISOString(),
                    adoptedHeadSha: verified.headSha,
                  },
                },
              },
            });
            if (reconciled) {
              current = reconciled;
              await persistRunNow(reconciled, 'post-pr-create-hook-reconcile', true);
            }
          }
        }
      }
    }
    if (!headMatchesApprovedOrAdopted) {
      assertLiveHeadMatchesPackage(runId, preparedPackage.headSha, head);
    }
    const selection = gateDecision?.selectionData ?? {};
    const selectedTarget: PublicationTarget =
      selection.publicationTarget === 'ready'
        ? 'ready'
        : selection.publicationTarget === 'draft'
          ? 'draft'
          : preparedPackage.publicationTarget;
    const selectedEvidenceKeys = preparedPackage.selectedEvidenceKeys;
    await verifyReadyGateSelectedEvidenceFiles(
      current,
      preparedPackage,
      selectedEvidenceKeys ?? [],
    );
    // The current title and body are published even when they differ from the
    // reviewed ones; only code and evidence changes refuse the approval.
    const readiness = await (context.assertGatePrerequisites ?? assertRunGateReady)(
      current,
      preparedPackage,
      resolvedAction,
    );
    assertAcceptedFindingsCurrent(gateDecision, readiness);
    const currentPackage = await assertReadyGatePackageInputsCurrent(current, preparedPackage);
    if (runSupersededSince(getRun(runId), generation))
      throw new Error('Finalization was superseded during gate validation');
    const approvedPackage: ReadyGatePrPackage = {
      ...currentPackage,
      publicationTarget: selectedTarget,
      approvedAt: current.engineState?.publishGate?.approvedAt ?? new Date().toISOString(),
    };
    emitWithBroadcast('substep', {
      name: 'publish-package',
      detail: `Publishing package to ${selectedTarget}`,
    });
    const published = await publishCompletionPackage(runId, approvedPackage, {
      publicationTarget: selectedTarget,
      comment: typeof selection.comment === 'string' ? selection.comment : undefined,
      selectedEvidenceKeys,
      emit: emitWithBroadcast,
    });
    recordPublishedDescription(runId, gateDecision?.id, published.publishedDescription);
    publicationStatus = published.publicationStatus;
    publicationTarget = selectedTarget;
    publishedPrNumber = published.prNumber;
    publishPackageHash = published.packageHash;
    publishBodyPostProcessed = published.bodyPostProcessed;
    publishedHeadSha = published.publishedHeadSha ?? approvedPackage.headSha;
    publishedBranch = approvedPackage.branch;
    // ADR-039 Amendment 10: the published commit is the graded output and the PR head.
    recordPrHead(runId, publishedHeadSha);
    void recordGradedOutputOnSlot({
      runId,
      source: 'committed',
      ref: publishedHeadSha ?? null,
    });
    emitWithBroadcast('substep', { name: 'refresh-links', detail: 'Refreshing PR run links' });
    await refreshRunLinks(runId);
  }

  // 5. Post reviewer comment if provided for legacy ready gates. Local-first
  // publication comments are handled inside publishCompletionPackage so they
  // cannot occur before approval and do not duplicate after publication.
  const prNumber = publicationApprovalGate ? publishedPrNumber : current.prNumber;
  let commentPosted = false;
  const comment = gateDecision?.selectionData?.comment as string | undefined;
  if (!artifactOnly && !publicationApprovalGate && comment && ciRepo && prNumber) {
    emitWithBroadcast('substep', {
      name: 'post-legacy-comment',
      detail: `Posting reviewer comment to PR #${prNumber}`,
    });
    try {
      await github.prComment(ciRepo, prNumber, comment, { force: true });
      commentPosted = true;
    } catch (err) {
      console.warn(`[run-engine] comment post failed: ${(err as Error).message}`);
    }
  }

  // 6. The round addressed the reviewers' threads; put the PR back in the
  // queue of everyone whose verdict is still CHANGES_REQUESTED. Only for
  // rounds that update the farm's own PR (never review-pr, which reviews
  // someone else's) and only when the round changed code: an already-fixed
  // or not-reproducible disposition mutates nothing on the PR.
  let reviewRerequested: string[] = [];
  if (
    !artifactOnly &&
    !adoption &&
    !noCodeDisposition &&
    ciRepo &&
    prNumber &&
    BRANCH_PUBLICATION_FLOWS.has(current.flowType)
  ) {
    emitWithBroadcast('substep', {
      name: 'rerequest-review',
      detail: `Re-requesting reviewers who asked for changes on PR #${prNumber}`,
    });
    reviewRerequested = await rerequestChangesRequestedReviewers(
      ciRepo,
      prNumber,
      `[run-engine] run ${runId.slice(0, 8)} —`,
    );
  }

  if (
    !artifactOnly &&
    !adoption &&
    !noCodeDisposition &&
    resolvedAction !== CLOSE_AS_SHIPPED_ACTION &&
    ciRepo &&
    prNumber &&
    BRANCH_PUBLICATION_FLOWS.has(current.flowType)
  ) {
    const completedHead = current.steps.find((step) => step.name === S.COMPLETE)?.outputs
      ?.publishedHeadSha;
    publishedHeadSha ??= typeof completedHead === 'string' ? completedHead : undefined;
    if (!publishedHeadSha)
      throw new Error('Completion publication HEAD missing; replay complete before finalize');
    emitWithBroadcast('substep', {
      name: 'verify-remote-head',
      detail: `Verifying origin contains published ${publishedHeadSha.slice(0, 8)}`,
    });
    await assertPublicationRemoteHead(current, publishedHeadSha, publishedBranch);
  }

  const cliCommand = `farmslot slot release ${current.slotId}`;
  return {
    inputs,
    outputs: {
      session: session ?? null,
      commentPosted,
      reviewRerequested,
      metricsSavedToTask,
      artifactPath: metricsSavedToTask ? 'artifacts/session-metrics.json' : undefined,
      costEstimate: current.metrics.costEstimate,
      model: current.metrics.model,
      runner: current.metrics.runner,
      cliCommand,
      publicationStatus,
      publicationTarget,
      publishedPrNumber,
      publishedHeadSha,
      packageHash: publishPackageHash,
      bodyPostProcessed: publishBodyPostProcessed,
      subSteps: collector.finish(),
    },
  };
}
