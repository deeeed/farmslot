import { isDeepStrictEqual } from 'node:util';

import {
  type AcceptedReviewRequest,
  assertPRMonitorConfig,
  type MonitoredPRIdentity,
  monitoredPRKey,
  parseGitHubRef,
  type PRMonitorConfig,
  type PRReviewRequest,
  type PRReviewSubmission,
  prReviewWorkflow,
  type PRRuleActionRecord,
  type PRRulePreview,
  type PRRulesListResult,
  type PRRuleSubject,
  type PRTeamConfig,
  type PRTeamProfile,
  type PRTriggerRule,
  type PRTriggerRuleConfig,
  type QaAfterReview,
  resolvePRWorkflowDefaults,
  reviewPublicationPending,
  reviewPublicationPolicyForRun,
  reviewResultForRun,
  type Run,
} from '@farmslot/protocol';

import { resolvePRExecution } from '../backlog/pr-execution.js';
import { GatewayMethodError } from '../core/method-error.js';
import { loadProjectConfig } from '../fleet/state.js';
import { GitHubPRUnavailableError } from '../integrations/github-errors.js';
import type { PRMonitoringService } from '../pr-monitoring/service.js';
import { publishPRAutomationResources } from '../resources/pr-automation-changes.js';
import { captureDirectReviewPublication } from '../review-publication/direct.js';
import {
  publishWorkspaceReview,
  ReviewPublicationInProgressError,
} from '../review-publication/provider.js';
import { approvedReviewDecision } from '../review-publication/selection.js';
import {
  getAllRunsWithArchived,
  getRun,
  getRunWithArchived,
  updateQaFollowUp,
  updateReviewPublication,
} from '../runs/store.js';
import {
  matchesPrincipalOwner,
  principalIdentityKey,
  type PrincipalOwner,
  principalOwnerGeneration,
  principalOwnerKey,
  runPrincipalOwner,
  runWithPrincipalOwner,
  runWithSystemOriginator,
  samePrincipalOwner,
} from '../security/work-originator.js';

import {
  assertAutomaticQaPolicy,
  assertAutomaticQaRequest,
  automaticQaKey,
  automaticQaSource,
} from './automatic-qa.js';
import {
  collectPRRuleSources,
  collectPRRuleTarget,
  collectPRSubmissionSources,
} from './github-sources.js';
import { MergedSubmissions } from './merged-submissions.js';
import { teamNotificationAudience } from './notification-audience.js';
import { buildPRReviewPreviewItem, buildPRRulePreview, type PRSourceScan } from './preview.js';
import { hasPublicationAuthorityConflict } from './publication-policy.js';
import { resolvePreviewQaPreset } from './qa-preset.js';
import { assertReviewNotStarting } from './review-start-guard.js';
import type { PRSourceCheckpoints } from './source-checkpoints.js';
import { requestedSourceReview, validateQaSourceReview } from './source-review.js';
import type { PRRuleStore } from './store.js';
import { acceptedPolicyChanged, submissionAwaitsStart } from './submissions.js';

export class PRRuleService {
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  private readonly scanning = new Map<string, Promise<PRRulePreview>>();
  private readonly submissionReads = new Map<string, Promise<PRReviewSubmission>>();
  mergedSubmissions = new MergedSubmissions();
  private actionDelivery?: Promise<void>;
  private qaFollowUps?: Promise<void>;
  private previousAudience = new Map<string, PrincipalOwner>();
  schedulerError?: string;

  private setSchedulerError(error: string | undefined): void {
    if (this.schedulerError === error) return;
    this.schedulerError = error;
    publishPRAutomationResources();
  }

  constructor(
    readonly store: PRRuleStore,
    private readonly authorized: (ownerId: string, generation?: number) => boolean,
    private readonly changed: (ownerId: string) => void,
    private readonly collect: (
      team: PRTeamProfile,
      rule: PRTriggerRule,
    ) => Promise<PRSourceScan> = collectPRRuleSources,
    private readonly collectSubmission: (
      team: PRTeamProfile,
      pr: MonitoredPRIdentity,
    ) => Promise<PRSourceScan> = collectPRSubmissionSources,
    private readonly monitors?: Pick<PRMonitoringService, 'store' | 'enrolled'>,
    private readonly collectTarget: (
      team: PRTeamProfile,
      rule: PRTriggerRule,
      pr: MonitoredPRIdentity,
    ) => Promise<PRSourceScan> = collectPRRuleTarget,
    private readonly checkpoints?: Pick<PRSourceCheckpoints, 'consume' | 'current' | 'prune'>,
    private readonly runChanged: (run: Run) => void = () => {},
    /** Current generation of a principal id; undefined when the id does not resolve. */
    private readonly recipientGeneration: (
      id: string,
    ) => number | undefined = principalOwnerGeneration,
  ) {
    this.previousAudience = this.notificationAudience(this.store.snapshotForRetention().teams);
  }

  start(): void {
    if (this.timer) return;
    const poll = () => {
      void this.tick().then(
        () => {
          this.setSchedulerError(undefined);
        },
        (error: unknown) => {
          // System failures remain visible in API status while the next scheduled sweep retries.
          this.setSchedulerError(error instanceof Error ? error.message : String(error));
        },
      );
    };
    this.timer = setInterval(poll, 30_000);
    this.timer.unref();
    poll();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  tick(now = Date.now()): Promise<void> {
    if (this.sweep) return this.sweep;
    this.sweep = runWithSystemOriginator(async () => {
      await this.reconcileQaAfterReviews();
      await this.reconcileReviewPublications();
      const snapshot = this.store.snapshot(({ teams, rules }) => ({ teams, rules }));
      await this.checkpoints?.prune(
        snapshot.rules.flatMap((rule) => {
          const team = snapshot.teams.find((team) => team.id === rule.config.teamId);
          return team
            ? [
                {
                  ownerId: rule.ownerId,
                  teamId: team.id,
                  teamRevision: team.revision,
                  ruleId: rule.id,
                  ruleRevision: rule.revision,
                },
              ]
            : [];
        }),
      );
      for (const rule of snapshot.rules) {
        if (!this.authorized(rule.ownerId, rule.ownerGeneration ?? 0)) continue;
        const nextScanAt = this.store.nextScanAt(rule.id);
        if (!rule.enabled || (nextScanAt && Date.parse(nextScanAt) > now)) continue;
        await runWithPrincipalOwner(rule, () => this.scan(rule.ownerId, rule.id));
      }
      for (const submission of this.store.snapshot((data) => data.submissions ?? [])) {
        if (await automaticQaSource(submission)) continue;
        if (
          !submissionAwaitsStart(submission, this.store) ||
          !this.authorized(submission.ownerId, submission.ownerGeneration ?? 0)
        )
          continue;
        await runWithPrincipalOwner(submission, () => this.recheckSubmission(submission));
      }
      // Requests can arrive and be read during the loop, so this looks at the store again.
      const stored = this.store.snapshot((data) => data.submissions ?? []);
      this.mergedSubmissions.retain(
        stored.filter((submission) => submissionAwaitsStart(submission, this.store)),
      );
      await this.deliverActions();
    }).finally(() => {
      this.sweep = undefined;
    });
    return this.sweep;
  }

  private notifyRunChange(runId: string): void {
    const run = getRun(runId);
    if (run) this.runChanged(run);
    this.notifyChanges();
  }

  async publishReview(ownerId: string, runId: string, reconcileExisting = false) {
    this.assertAuthorized(ownerId);
    const existing = await getRunWithArchived(runId);
    if (!existing) throw new Error('Review run is unavailable');
    const run = structuredClone(existing);
    const gate = run.reviewPublication?.gate;
    if (gate && approvedReviewDecision(run)?.id !== gate.decisionId)
      throw new Error('Publication gate is not approved');
    const direct = gate?.publication ?? run.reviewPublication?.direct;
    const policy = reviewPublicationPolicyForRun(run);
    if (!policy?.enabled || (!direct && run.prWork?.kind !== 'review'))
      throw new Error('PR publication was not requested when this review was admitted');
    const publicationOwner = direct ?? run.prWork?.review;
    if (
      !publicationOwner ||
      !matchesPrincipalOwner(publicationOwner, ownerId) ||
      !this.authorized(ownerId, publicationOwner.ownerGeneration ?? 0)
    )
      throw new Error('Review publication identity changed');
    if ((direct?.ownerId ?? run.prWork?.review?.ownerId) !== ownerId)
      throw new Error('Review publication belongs to another principal');
    if (direct && run.prWork && !gate) throw new Error('Ambiguous publication authority');
    if (run.status !== 'done' && !reconcileExisting)
      throw new Error('Review must complete before publication');
    const pr = direct?.pr ?? run.prWork!.pr;
    const authorize = async () => {
      this.assertAuthorized(ownerId, publicationOwner.ownerGeneration ?? 0);
      const current = await getRunWithArchived(runId);
      if (
        !current ||
        current.status !== run.status ||
        !isDeepStrictEqual(current.prWork, run.prWork) ||
        !isDeepStrictEqual(current.reviewResult, run.reviewResult) ||
        !isDeepStrictEqual(approvedReviewDecision(current), approvedReviewDecision(run)) ||
        !isDeepStrictEqual(current.reviewPublication?.gate, gate) ||
        !isDeepStrictEqual(current.reviewPublication?.direct, run.reviewPublication?.direct)
      )
        throw new Error('Review source changed during publication');
      if (direct) {
        const selected = captureDirectReviewPublication(
          {
            flowType: 'review-pr',
            project: run.project,
            ticketOrPr: run.ticketOrPr,
            publishReview: direct.requested,
            reviewTeamId: policy.teamId,
          },
          await loadProjectConfig(run.project),
          ownerId,
        );
        if (!selected?.policy.enabled || !isDeepStrictEqual(selected.policy, policy))
          throw new Error('Direct publication policy or account changed after admission');
        return;
      }
      const intent = this.store.intent(run.prWork!.sourceId);
      if (!intent || intent.runId !== runId || intent.headSha !== run.prWork!.headSha)
        throw new Error('Publication is not linked to the admitted review intent');
      const source = intent.contributions.find(
        (entry) =>
          entry.eligible && matchesPrincipalOwner(entry, ownerId) && entry.teamId === policy.teamId,
      );
      if (!source) throw new Error('Review publication source is no longer eligible');
      if (hasPublicationAuthorityConflict(intent, this.store.snapshot().teams))
        throw new Error('Publishing a shared review requires one owner and GitHub account');
      const team = this.store.team(policy.teamId, ownerId);
      if (!isDeepStrictEqual(team.config.account, policy.account))
        throw new Error('Review publication account changed after admission');
      const repository = team.config.repositories.find(
        (entry) => entry.repo.toLowerCase() === run.prWork!.pr.repo.toLowerCase(),
      );
      if (repository?.project !== run.project)
        throw new Error('Review publication project mapping changed');
      const project = await loadProjectConfig(run.project);
      let request;
      let rulePolicy;
      if (source.submissionId !== undefined) {
        const submission = this.store.submission(source.submissionId, ownerId);
        if (submission.cancelledAt) throw new Error('Review request was cancelled');
        request = submission.request;
      } else {
        const rule = this.store.rule(source.ruleId, ownerId);
        if (!rule.enabled) throw new Error('Review automation rule is disabled');
        rulePolicy = rule.config.actions.find((action) => action.kind === 'review');
        if (!rulePolicy) throw new Error('Rule no longer requests review');
      }
      const resolved = resolvePRWorkflowDefaults({
        workflow: 'review-pr',
        request,
        rule: rulePolicy,
        repository,
        team: team.config,
        farm: project?.workflowDefaults,
      });
      if (resolved.review.publishReview !== true && !approvedReviewDecision(run))
        throw new Error('Current policy does not permit review publication');
      this.assertAuthorized(ownerId);
    };
    try {
      const receipt = await publishWorkspaceReview({
        run,
        reconcileExisting,
        ownerId,
        ...(publicationOwner.ownerGeneration !== undefined
          ? { ownerGeneration: publicationOwner.ownerGeneration }
          : {}),
        account: policy.account,
        pr,
        authorize,
        readReceipt: async () => (await getRunWithArchived(runId))?.reviewPublication?.receipt,
        saveReceipt: async (receipt) => {
          await updateReviewPublication(runId, { receipt, error: undefined });
          this.notifyRunChange(runId);
        },
      });
      return receipt;
    } catch (error) {
      // A concurrent caller did not attempt publication; preserve the active flight's receipt.
      if (error instanceof ReviewPublicationInProgressError) throw error;
      await updateReviewPublication(runId, {
        error: error instanceof Error ? error.message : String(error),
      });
      this.notifyRunChange(runId);
      throw error;
    }
  }

  private async reconcileReviewPublications(): Promise<void> {
    for (const run of await getAllRunsWithArchived())
      if (reviewPublicationPending(run)) await this.publishCompletedReview(run.id);
  }

  /**
   * Publish one completed review the moment it finishes, instead of waiting for the next sweep.
   * The sweep still retries; either way the run ends with a receipt or a recorded error.
   */
  async publishCompletedReview(runId: string): Promise<void> {
    // Read the run now: a sweep's earlier copy can predate a receipt or error that just landed.
    const run = await getRunWithArchived(runId);
    if (!run || !reviewPublicationPending(run)) return;
    const owner =
      run.reviewPublication?.gate?.publication ??
      run.reviewPublication?.direct ??
      run.prWork?.review;
    // A publish that cannot run must say why, not wait forever behind a skipped sweep.
    if (!owner) {
      await this.recordPublicationError(run.id, 'Review publication has no owner');
      return;
    }
    if (!this.authorized(owner.ownerId, owner.ownerGeneration ?? 0)) {
      await this.recordPublicationError(
        run.id,
        `Publication owner ${owner.ownerId} has no automation authority`,
      );
      return;
    }
    const ownerId = owner.ownerId;
    try {
      const receipt = await runWithPrincipalOwner(owner, () => this.publishReview(ownerId, run.id));
      console.log(
        `[review-publication] run ${run.id.slice(0, 8)} published ${receipt.state} ${receipt.url ?? ''}`.trim(),
      );
    } catch (error) {
      if (error instanceof ReviewPublicationInProgressError) return;
      // Publication failure is durable and visible; the completed static review stays available.
      // A new explicit retry reconciles uncertain provider outcomes instead of polling forever.
      await this.recordPublicationError(
        run.id,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async recordPublicationError(runId: string, error: string): Promise<void> {
    console.warn(`[review-publication] run ${runId.slice(0, 8)} not published: ${error}`);
    if ((await getRunWithArchived(runId))?.reviewPublication?.error) return;
    await updateReviewPublication(runId, { error });
    this.notifyRunChange(runId);
  }

  reconcileQaAfterReviews(): Promise<void> {
    if (this.qaFollowUps) return this.qaFollowUps;
    this.qaFollowUps = runWithSystemOriginator(() => this.reconcileQaAfterReviewsOnce()).finally(
      () => {
        this.qaFollowUps = undefined;
      },
    );
    return this.qaFollowUps;
  }

  private async updateQaFollowUp(
    runId: string,
    patch: Partial<Pick<QaAfterReview, 'state' | 'teamId' | 'submissionId' | 'intentId' | 'error'>>,
  ): Promise<void> {
    if (await updateQaFollowUp(runId, patch)) this.notifyRunChange(runId);
  }

  private async reconcileQaAfterReviewsOnce(): Promise<void> {
    for (const candidate of await getAllRunsWithArchived()) {
      const run = await getRunWithArchived(candidate.id);
      if (!run?.qaAfterReview || run.flowType !== 'review-pr') continue;
      const followUp = run.qaAfterReview;
      const owner = runPrincipalOwner(run) ?? { ownerId: '' };
      const ownerId = owner.ownerId;
      const key = automaticQaKey(run.id, followUp.selection.profile.id);
      let receipt = this.store
        .snapshot()
        .submissions?.find(
          (item) => samePrincipalOwner(item, owner) && item.request.idempotencyKey === key,
        );
      if (!receipt && followUp.submissionId)
        receipt = this.store
          .snapshot()
          .submissions?.find(
            (item) => samePrincipalOwner(item, owner) && item.id === followUp.submissionId,
          );
      if (!receipt && run.status === 'done') {
        const headSha = reviewResultForRun(run)?.reviewSnapshot?.headSha;
        receipt = [...(this.store.snapshot().submissions ?? [])].reverse().find((item) => {
          if (
            !samePrincipalOwner(item, owner) ||
            item.sourceReview?.runId !== run.id ||
            item.sourceReview.headSha !== headSha ||
            !item.intentId
          )
            return false;
          const intent = this.store.intent(item.intentId);
          const child = intent?.runId ? getRun(intent.runId) : undefined;
          return child?.flowType === 'qa' && isDeepStrictEqual(child.qa, followUp.selection);
        });
      }
      try {
        if (!ownerId || !this.authorized(ownerId, owner.ownerGeneration ?? 0))
          throw new Error('Automatic QA source owner no longer has automation authority');
        if (receipt) {
          if (receipt.request.idempotencyKey === key) assertAutomaticQaRequest(run, receipt);
          else if (receipt.sourceReview?.runId !== run.id)
            throw new Error('Recorded QA receipt belongs to another source review');
          const intent = receipt.intentId ? this.store.intent(receipt.intentId) : undefined;
          if (intent?.runId || ['running', 'completed', 'failed'].includes(intent?.status ?? '')) {
            await this.updateQaFollowUp(run.id, {
              state: 'submitted',
              submissionId: receipt.id,
              intentId: receipt.intentId,
              error: undefined,
            });
            continue;
          }
          if (receipt.cancelledAt)
            throw new Error(
              'Automatic QA was cancelled; use explicit Run QA to request another execution',
            );
        } else {
          if (followUp.submissionId)
            throw new Error(
              'Automatic QA receipt is unavailable; inspect the recorded request before retrying',
            );
          if (run.status !== 'done') {
            if (run.status === 'failed' || run.status === 'cancelled')
              await this.updateQaFollowUp(run.id, {
                state: 'blocked',
                error: 'Static review did not complete; automatic QA was not requested',
              });
            continue;
          }
          if (!ownerId) throw new Error('Automatic QA has no source review owner');
          this.assertAuthorized(ownerId, owner.ownerGeneration ?? 0);
          assertAutomaticQaPolicy(run, await loadProjectConfig(run.project));
          const ref = parseGitHubRef(run.ticketOrPr);
          const pr =
            run.prWork?.pr ??
            (ref ? { host: 'github.com', repo: ref.repo, number: ref.number } : undefined);
          if (!pr) throw new Error('Automatic QA source has no canonical PR identity');
          await runWithPrincipalOwner(owner, () =>
            validateQaSourceReview({ runId: run.id, ownerId, project: run.project, pr }),
          );
          const sourceIntent =
            run.prWork?.kind === 'review' ? this.store.intent(run.prWork.sourceId) : undefined;
          if (run.prWork?.kind === 'review' && !sourceIntent)
            throw new Error('Automatic QA source team context is unavailable');
          const sourceTeams = new Set(
            sourceIntent?.contributions
              .filter((source) => samePrincipalOwner(source, owner))
              .map((source) => source.teamId),
          );
          const teams = this.store
            .snapshot()
            .teams.filter(
              (team) =>
                samePrincipalOwner(team, owner) &&
                team.config.account.host.toLowerCase() === pr.host.toLowerCase() &&
                team.config.repositories.some(
                  (policy) =>
                    policy.project === run.project &&
                    policy.repo.toLowerCase() === pr.repo.toLowerCase(),
                ),
            );
          const selected = followUp.teamId
            ? teams.filter((team) => team.id === followUp.teamId)
            : sourceTeams.size
              ? teams.filter((team) => sourceTeams.has(team.id))
              : teams;
          if (selected.length !== 1)
            throw new Error(
              'Automatic QA needs one unambiguous current team mapping for this owner, project and PR',
            );
          await this.updateQaFollowUp(run.id, {
            state: 'pending',
            teamId: selected[0].id,
            error: undefined,
          });
          receipt = await runWithPrincipalOwner(owner, () =>
            this.submit(ownerId, {
              teamId: selected[0].id,
              pr,
              sourceReviewRunId: run.id,
              idempotencyKey: key,
              autoStart: true,
              ...(followUp.execution ? { execution: followUp.execution } : {}),
              review: followUp.review,
              source: { client: 'farm-after-review' },
            }),
          );
        }
        receipt = await runWithPrincipalOwner(owner, () => this.recheckSubmission(receipt!));
        const intent = receipt.intentId ? this.store.intent(receipt.intentId) : undefined;
        const source = intent?.contributions.find((entry) => entry.submissionId === receipt!.id);
        const error =
          receipt.error ||
          source?.configurationErrors.join('; ') ||
          (intent?.status === 'needs-configuration' ? intent.waitingReason : undefined);
        await this.updateQaFollowUp(run.id, {
          state: error ? 'blocked' : 'submitted',
          submissionId: receipt.id,
          intentId: receipt.intentId,
          error,
        });
      } catch (error) {
        await this.updateQaFollowUp(run.id, {
          state: 'blocked',
          ...(receipt ? { submissionId: receipt.id, intentId: receipt.intentId } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async saveTeam(
    ownerId: string,
    config: PRTeamConfig,
    id?: string,
    revision?: number,
  ): Promise<PRTeamProfile> {
    this.assertAuthorized(ownerId);
    // The store's revision check refuses the save if this profile changes before it is written.
    const previous = id ? this.store.list(ownerId).teams.find((team) => team.id === id) : undefined;
    const generations = Object.fromEntries(
      config.notificationPrincipalIds.flatMap((recipient) => {
        // A kept recipient stays bound to the identity it was added as, even after id reuse.
        const generation = previous?.config.notificationPrincipalIds.includes(recipient)
          ? (previous.notificationPrincipalGenerations?.[recipient] ?? 0)
          : this.recipientGeneration(recipient);
        if (generation === undefined)
          throw new Error(`Notification recipient ${recipient} does not resolve to a principal`);
        return generation > 0 ? [[recipient, generation]] : [];
      }),
    );
    const team = await this.store.saveTeam(ownerId, config, id, revision, generations);
    this.notifyChanges();
    return team;
  }
  async saveRule(
    ownerId: string,
    config: PRTriggerRuleConfig,
    id?: string,
    revision?: number,
  ): Promise<PRTriggerRule> {
    this.assertAuthorized(ownerId);
    const rule = await this.store.saveRule(ownerId, config, id, revision);
    this.notifyChanges();
    return rule;
  }
  async preview(ownerId: string, id: string, target?: MonitoredPRIdentity): Promise<PRRulePreview> {
    this.assertAuthorized(ownerId);
    const rule = this.store.rule(id, ownerId);
    const team = this.store.team(rule.config.teamId, ownerId);
    const scan = target
      ? await this.collectTarget(team, rule, target)
      : await this.collect(team, rule);
    const mappedProjects = new Set(
      scan.subjects.flatMap((subject) => {
        const project = team.config.repositories.find(
          (policy) => policy.repo.toLowerCase() === subject.pr.repo.toLowerCase(),
        )?.project;
        return project ? [project] : [];
      }),
    );
    const projects = new Map(
      await Promise.all(
        [...mappedProjects].map(
          async (project) => [project, await loadProjectConfig(project)] as const,
        ),
      ),
    );
    const result = buildPRRulePreview(
      team,
      rule,
      scan,
      Object.fromEntries([...projects].map(([name, project]) => [name, project?.workflowDefaults])),
    );
    const validations = new Map<string, string[]>();
    const reviewAction = rule.config.actions.find((action) => action.kind === 'review');
    const monitorAction = rule.config.actions.find((action) => action.kind === 'monitor');
    for (const item of result.items) {
      const profiles = [
        ...(reviewAction && item.execution
          ? [{ kind: 'review' as const, execution: item.execution }]
          : []),
        ...(monitorAction?.policy.mode === 'automatic-repair'
          ? [{ kind: 'monitor' as const, execution: monitorAction.policy.execution }]
          : []),
      ];
      if (!item.project) continue;
      if (prReviewWorkflow(item.review) === 'qa') {
        resolvePreviewQaPreset(
          item,
          projects.get(item.project)?.qa,
          projects.get(item.project)?.workflowDefaults,
        );
      }
      for (const profile of profiles) {
        const key = JSON.stringify([item.project, item.subject.pr.repo, profile.execution]);
        let errors = validations.get(key);
        if (!errors) {
          errors = (
            await resolvePRExecution(item.project, item.subject.pr.repo, [profile.execution], {
              ownerId,
            })
          ).errors;
          validations.set(key, errors);
        }
        if (profile.kind === 'review') item.configurationErrors.push(...errors);
        else if (errors.length) item.actionErrors = { ...item.actionErrors, monitor: errors };
      }
    }
    this.assertAuthorized(ownerId);
    return result;
  }

  /** Route a webhook hint through source ownership checks; payload facts never admit work. */
  async routeWebhook(pr: MonitoredPRIdentity): Promise<'rules' | 'legacy' | 'unknown'> {
    const snapshot = this.store.snapshot();
    const matched: string[] = [];
    const relevant: string[] = [];
    let uncertain = false;
    for (const rule of snapshot.rules) {
      if (!rule.enabled) continue;
      const team = snapshot.teams.find((item) => item.id === rule.config.teamId);
      if (!team) {
        uncertain = true;
        continue;
      }
      if (team.config.account.host.toLowerCase() !== pr.host.toLowerCase()) continue;
      const repositorySource = team.config.sources.some(
        (source) =>
          source.kind === 'repository' && source.repo.toLowerCase() === pr.repo.toLowerCase(),
      );
      if (
        !repositorySource &&
        !team.config.sources.some((source) => source.kind === 'github-project')
      )
        continue;
      relevant.push(rule.id);
      if (!this.authorized(rule.ownerId, rule.ownerGeneration ?? 0)) {
        uncertain = true;
        continue;
      }
      if (repositorySource) {
        matched.push(rule.id);
        continue;
      }
      try {
        // Source membership and view filters own webhook routing. Team/rule
        // predicates are evaluated by the subsequent normal scan, not here.
        const scan = await runWithPrincipalOwner(rule, () =>
          this.collectTarget(
            {
              ...team,
              config: { ...team.config, predicate: { kind: 'all', items: [] }, repositories: [] },
            },
            { ...rule, config: { ...rule.config, predicate: { kind: 'all', items: [] } } },
            pr,
          ),
        );
        if (!scan.complete) {
          uncertain = true;
          continue;
        }
        if (scan.subjects.some((subject) => monitoredPRKey(subject.pr) === monitoredPRKey(pr)))
          matched.push(rule.id);
      } catch (error) {
        if (error instanceof GitHubPRUnavailableError) continue;
        // Failed membership reads must block legacy fallback; the delivery can
        // be retried after access/quota recovers and the reason stays visible.
        this.setSchedulerError(
          `Webhook source lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        uncertain = true;
      }
    }
    const scheduled = await this.store.scheduleWebhookRefresh(
      snapshot,
      matched,
      this.authorized,
      relevant,
    );
    if (matched.length) this.notifyChanges();
    if (!scheduled || uncertain) return 'unknown';
    return matched.length ? 'rules' : 'legacy';
  }

  async refreshTarget(
    ownerId: string,
    id: string,
    pr: MonitoredPRIdentity,
  ): Promise<PRRulePreview> {
    const preview = await this.preview(ownerId, id, pr);
    if (preview.complete) {
      const applied = await this.store.applyPreview(
        ownerId,
        preview,
        () => this.authorized(ownerId),
        monitoredPRKey(pr),
      );
      if (!applied)
        throw new Error('Review policy changed during targeted observation; retry admission');
      this.notifyChanges();
    }
    return preview;
  }
  async enable(
    ownerId: string,
    id: string,
    revision: number,
    enabled: boolean,
    backfill: boolean,
  ): Promise<PRTriggerRule> {
    this.assertAuthorized(ownerId);
    let teamRevision: number | undefined;
    let baseline: PRRulePreview | undefined;
    if (enabled) {
      const preview = await this.preview(ownerId, id);
      teamRevision = preview.teamRevision;
      baseline = preview;
      if (!preview.complete)
        throw new Error(
          `Cannot enable incomplete source configuration: ${preview.sourceErrors.join('; ')}`,
        );
    }
    const rule = await this.store.setEnabled(
      ownerId,
      id,
      revision,
      enabled,
      backfill,
      teamRevision,
      baseline,
      () =>
        this.authorized(ownerId) &&
        (!baseline?.sourceProgress ||
          !this.checkpoints ||
          this.checkpoints.current(baseline.sourceProgress.id)),
    );
    this.notifyChanges();
    if (enabled) await this.scan(ownerId, id);
    return this.store.rule(rule.id, ownerId);
  }
  scan(ownerId: string, id: string): Promise<PRRulePreview> {
    const rule = this.store.rule(id, ownerId);
    const team = this.store.team(rule.config.teamId, ownerId);
    const key = `${ownerId}:${id}:${rule.revision}:${team.revision}`;
    const existing = this.scanning.get(key);
    if (existing) return existing;
    const work = this.scanOnce(ownerId, id).finally(() => this.scanning.delete(key));
    this.scanning.set(key, work);
    return work;
  }
  private async scanOnce(ownerId: string, id: string): Promise<PRRulePreview> {
    const rule = this.store.rule(id, ownerId);
    const team = this.store.team(rule.config.teamId, ownerId);
    let result: PRRulePreview;
    try {
      result = await this.preview(ownerId, id);
    } catch (error) {
      result = buildPRRulePreview(team, rule, {
        subjects: [],
        complete: false,
        errors: [error instanceof Error ? error.message : String(error)],
        ignoredItems: 0,
      });
    }
    const currentSource = () =>
      !result.sourceProgress ||
      !this.checkpoints ||
      this.checkpoints.current(result.sourceProgress.id);
    const applied = await this.store.applyPreview(
      ownerId,
      result,
      () => this.authorized(ownerId) && currentSource(),
    );
    if (applied && result.sourceProgress) await this.checkpoints?.consume(result.sourceProgress.id);
    await this.deliverActions();
    this.notifyChanges();
    return result;
  }
  private canReadNotification(
    action: PRRuleActionRecord,
    principalId: string,
    teams?: PRTeamProfile[],
  ): boolean {
    if (
      action.kind !== 'notify' ||
      action.status !== 'applied' ||
      !this.authorized(principalId) ||
      !this.authorized(action.ownerId, action.ownerGeneration ?? 0)
    )
      return false;
    if (principalId === action.ownerId) return matchesPrincipalOwner(action, principalId);
    const team = (teams ?? this.store.snapshot((data) => data.teams)).find(
      (item) => item.id === action.teamId,
    );
    return (
      !!team?.config.notificationPrincipalIds.includes(principalId) &&
      (team.notificationPrincipalGenerations?.[principalId] ?? 0) ===
        principalOwnerGeneration(principalId) &&
      team.config.account.host.toLowerCase() === action.account.host.toLowerCase() &&
      team.config.account.login.toLowerCase() === action.account.login.toLowerCase()
    );
  }

  list(principalId: string): PRRulesListResult {
    if (!this.authorized(principalId))
      return { teams: [], rules: [], intents: [], actions: [], notifications: [] };
    const snapshot = this.store.snapshot(({ actions, rules, teams }) => ({
      actions,
      rules,
      teams,
    }));
    return {
      ...this.store.list(principalId),
      notifications: (snapshot.actions ?? [])
        .filter((action) => this.canReadNotification(action, principalId, snapshot.teams))
        .map((action) => {
          const rule = snapshot.rules.find((item) => item.id === action.ruleId);
          return {
            id: action.id,
            teamId: action.teamId,
            pr: action.subject.pr,
            headSha: action.subject.headSha,
            title: action.subject.title,
            ruleName: action.ruleName,
            teamName: action.teamName,
            reasons: action.reasons,
            current: action.current && !!rule?.enabled && !rule.scan.error,
            createdAt: action.createdAt,
            acknowledgedAt: action.acknowledgedBy[principalIdentityKey(principalId)],
          };
        }),
    };
  }

  async acknowledgeAction(principalId: string, id: string): Promise<void> {
    this.assertAuthorized(principalId);
    await this.store.acknowledgeAction(id, principalId, () => {
      const action = this.store.action(id);
      return !!action && this.canReadNotification(action, principalId);
    });
    this.notifyChanges();
  }

  private notificationAudience(
    teams: PRTeamProfile[] = this.store.snapshot((data) => data.teams),
  ): Map<string, PrincipalOwner> {
    return new Map(
      teamNotificationAudience(teams).map((owner) => [principalOwnerKey(owner), owner]),
    );
  }

  notifyChanges(): void {
    let audience: Map<string, PrincipalOwner>;
    try {
      audience = this.notificationAudience();
    } catch (error) {
      if (
        !(error instanceof GatewayMethodError) ||
        !['SOURCE_UNAVAILABLE', 'REVIEW_WORKSPACE_CLEANUP_PENDING'].includes(error.code)
      )
        throw error;
      // A refused source has no safe owner-scoped payload. Keep reads/actions refused
      // and invalidate the shared resource; schedulers retain their error and retry.
      publishPRAutomationResources();
      return;
    }
    for (const owner of new Map([...this.previousAudience, ...audience]).values())
      runWithPrincipalOwner(owner, () => this.changed(owner.ownerId));
    this.previousAudience = audience;
  }

  deliverActions(): Promise<void> {
    if (this.actionDelivery) return this.actionDelivery;
    this.actionDelivery = runWithSystemOriginator(() => this.deliverActionsOnce()).finally(() => {
      this.actionDelivery = undefined;
    });
    return this.actionDelivery;
  }

  private async deliverActionsOnce(): Promise<void> {
    let validations = 0;
    // The store's actions are shared and frozen: sort a copy.
    const actions = [...(this.store.snapshot().actions ?? [])];
    actions.sort(
      (a, b) =>
        (a.nextValidationAt ?? '').localeCompare(b.nextValidationAt ?? '') ||
        a.createdAt.localeCompare(b.createdAt),
    );
    const startedAt = Date.now();
    for (const action of actions) {
      if (
        !this.store.actionIsCurrent(action.id) ||
        (action.nextValidationAt && Date.parse(action.nextValidationAt) > startedAt)
      )
        continue;
      const isCurrent = () => {
        const current = this.store.action(action.id);
        return (
          !this.store.admissionPending &&
          this.authorized(action.ownerId, action.ownerGeneration ?? 0) &&
          this.store.actionIsCurrent(action.id) &&
          current?.ruleRevision === action.ruleRevision &&
          current.teamRevision === action.teamRevision
        );
      };
      if (!isCurrent()) continue;
      try {
        if (action.requiresFreshValidation) {
          if (validations++ >= 25) break;
          const fresh = await runWithPrincipalOwner(action, () =>
            this.preview(action.ownerId, action.ruleId, action.subject.pr),
          );
          if (!fresh.complete)
            throw new Error(
              `Fresh source observations are incomplete: ${fresh.sourceErrors.join('; ')}`,
            );
          const item = fresh.items.find(
            (item) => monitoredPRKey(item.subject.pr) === monitoredPRKey(action.subject.pr),
          );
          const valid = await this.store.validatePendingAction(action, item, () =>
            this.authorized(action.ownerId, action.ownerGeneration ?? 0),
          );
          if (!valid || action.kind === 'notify') {
            this.notifyChanges();
            continue;
          }
        }
        if (action.kind === 'notify') continue;
        if (!this.monitors) throw new Error('PR monitoring is unavailable');
        if (!action.monitorPolicy) throw new Error('Monitor action has no policy');
        const config: PRMonitorConfig = {
          pr: action.subject.pr,
          account: action.account,
          teamId: action.teamId,
          project: action.project,
          policy: action.monitorPolicy,
          pollIntervalMs: action.monitorPollIntervalMs ?? 300_000,
          watchedChecks: [],
          automaticAttemptLimit: 2,
          cooldownMs: 900_000,
        };
        assertPRMonitorConfig(config);
        const monitor = await runWithPrincipalOwner(action, () =>
          this.monitors!.store.enrollRule(action.ownerId, config, isCurrent),
        );
        if (!monitor) continue;
        await this.store.completeAction(action.id, { monitorId: monitor.id });
        await runWithPrincipalOwner(action, () =>
          this.monitors!.enrolled(monitor.id, action.ownerId),
        );
      } catch (error) {
        // Keep the durable receipt actionable. Pending enrollment retries; an applied monitor owns observation errors.
        await this.store.completeAction(action.id, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.notifyChanges();
    }
  }
  async decideReview(ownerId: string, id: string, action: 'accept' | 'defer'): Promise<void> {
    this.assertAuthorized(ownerId);
    if (action === 'accept') {
      const intent = this.store.list(ownerId).intents.find((item) => item.id === id);
      if (!intent) throw new Error('Review intent not found');
      assertReviewNotStarting(id);
      if (['running', 'completed', 'failed'].includes(intent.status))
        throw new Error('Use the linked run controls for a review that has already started');
      for (const source of intent.contributions.filter((source) => source.eligible)) {
        if (source.submissionId !== undefined) {
          const submission = await this.refreshSubmission(ownerId, source.submissionId);
          if (submission.error) throw new Error(submission.error);
        } else {
          const preview = await this.refreshTarget(ownerId, source.ruleId, intent.pr);
          if (!preview.complete)
            throw new Error('Current GitHub review status could not be verified.');
        }
      }
    }
    await this.store.decideReview(id, ownerId, action, assertReviewNotStarting);
    this.notifyChanges();
  }

  async submit(
    ownerId: string,
    request: PRReviewRequest,
    accepted?: AcceptedReviewRequest,
  ): Promise<PRReviewSubmission> {
    this.assertAuthorized(ownerId);
    const existing = this.store
      .list(ownerId)
      .submissions?.find((entry) => entry.request.idempotencyKey === request.idempotencyKey);
    const sourceReview = existing
      ? undefined
      : await requestedSourceReview(request, ownerId, () =>
          this.store.team(request.teamId, ownerId),
        );
    const submission = await this.store.submit(ownerId, request, sourceReview, accepted);
    this.notifyChanges();
    void this.refreshSubmission(ownerId, submission.id).catch((error: unknown) => {
      // The receipt is durable. Expose persistence/policy races while the scheduled sweep retries.
      this.setSchedulerError(error instanceof Error ? error.message : String(error));
      this.notifyChanges();
    });
    return submission;
  }
  async cancelSubmission(
    ownerId: string,
    id: string,
    revision: number,
  ): Promise<PRReviewSubmission> {
    this.assertAuthorized(ownerId);
    const submission = await this.store.cancelSubmission(
      ownerId,
      id,
      revision,
      assertReviewNotStarting,
    );
    this.notifyChanges();
    return submission;
  }
  refreshSubmission(ownerId: string, id: string): Promise<PRReviewSubmission> {
    const key = `${ownerId}:${id}`;
    const existing = this.submissionReads.get(key);
    if (existing) return existing;
    const work = this.refreshSubmissionOnce(ownerId, id).finally(() =>
      this.submissionReads.delete(key),
    );
    this.submissionReads.set(key, work);
    return work;
  }
  /** The scheduled read: a request already refused for a merged PR keeps its stored result. */
  private async recheckSubmission(submission: PRReviewSubmission): Promise<PRReviewSubmission> {
    const team = this.store.team(submission.request.teamId, submission.ownerId);
    if (this.mergedSubmissions.has(submission, team.revision)) return submission;
    return this.refreshSubmission(submission.ownerId, submission.id);
  }
  /** Loads a changed rule file. Reads made for the replaced data, finished or not, do not count. */
  async reload(): Promise<void> {
    if (!(await this.store.reloadFromFile())) return;
    this.mergedSubmissions = new MergedSubmissions();
    this.notifyChanges();
  }
  private async refreshSubmissionOnce(ownerId: string, id: string): Promise<PRReviewSubmission> {
    const { mergedSubmissions } = this;
    const submission = this.store.submission(id, ownerId);
    if (!submissionAwaitsStart(submission, this.store)) return submission;
    const team = this.store.team(submission.request.teamId, ownerId);
    let subject: PRRuleSubject | undefined;
    let result: Parameters<PRRuleStore['applySubmission']>[4];
    try {
      this.assertAuthorized(ownerId);
      const outdated = acceptedPolicyChanged(submission.accepted, team.revision);
      if (outdated) throw new Error(outdated);
      const projectName = team.config.repositories.find(
        (policy) => policy.repo.toLowerCase() === submission.request.pr.repo.toLowerCase(),
      )?.project;
      const project = projectName ? await loadProjectConfig(projectName) : null;
      const automaticSource = await automaticQaSource(submission);
      if (automaticSource) {
        assertAutomaticQaRequest(automaticSource, submission);
        if (
          projectName !== automaticSource.project ||
          team.config.account.host.toLowerCase() !== submission.request.pr.host.toLowerCase()
        )
          throw new Error('Automatic QA team mapping changed after submission');
        assertAutomaticQaPolicy(automaticSource, project);
      }
      const scan = await this.collectSubmission(team, submission.request.pr);
      if (!scan.complete || scan.subjects.length !== 1)
        throw new Error(scan.errors.join('; ') || 'Requested PR observation is incomplete');
      [subject] = scan.subjects;
      const sourceReview = submission.request.sourceReviewRunId
        ? await validateQaSourceReview({
            runId: submission.request.sourceReviewRunId,
            ownerId,
            project: projectName,
            pr: submission.request.pr,
            expected: submission.sourceReview,
            observedHeadSha: scan.subjects[0].headSha,
          })
        : undefined;
      const item = buildPRReviewPreviewItem(
        team,
        scan.subjects[0],
        {
          kind: 'all',
          items: [
            { kind: 'compare', field: 'state', operator: 'equals', value: 'open' },
            { kind: 'compare', field: 'draft', operator: 'equals', value: false },
          ],
        },
        {
          kind: 'review',
          autoStart: submission.request.autoStart,
          execution: submission.request.execution,
          review: submission.request.review,
        },
        project?.workflowDefaults,
        'request',
      );
      if (sourceReview) item.sourceReview = sourceReview;
      if (item.project && prReviewWorkflow(item.review) === 'qa') {
        resolvePreviewQaPreset(item, project?.qa, project?.workflowDefaults);
      }
      if (item.project && item.execution)
        item.configurationErrors.push(
          ...(
            await resolvePRExecution(item.project, item.subject.pr.repo, [item.execution], {
              ownerId,
            })
          ).errors,
        );
      if (automaticSource)
        assertAutomaticQaPolicy(
          automaticSource,
          item.project ? await loadProjectConfig(item.project) : null,
        );
      this.assertAuthorized(ownerId);
      if (sourceReview)
        await validateQaSourceReview({
          runId: sourceReview.runId,
          ownerId,
          project: item.project,
          pr: item.subject.pr,
          expected: sourceReview,
          observedHeadSha: item.subject.headSha,
        });
      result = { item };
    } catch (error) {
      // Keep the durable request actionable and withdraw stale admission while source access recovers.
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    const current = await this.store.applySubmission(
      ownerId,
      id,
      submission.revision,
      team.revision,
      result,
    );
    mergedSubmissions.record(current, team.revision, subject);
    this.notifyChanges();
    return current;
  }
  private assertAuthorized(ownerId: string, generation?: number): void {
    if (!this.authorized(ownerId, generation))
      throw new Error('Rule owner no longer has automation authority');
  }
}
