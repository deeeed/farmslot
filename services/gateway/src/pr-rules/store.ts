import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import {
  assertPRReviewRequest,
  assertPRTeamConfig,
  assertPRTriggerRuleConfig,
  type MonitoredPRIdentity,
  monitoredPRKey,
  type PRReviewContribution,
  type PRReviewIntent,
  type PRReviewRequest,
  type PRReviewSubmission,
  type PRRuleActionRecord,
  type PRRulePreview,
  type PRRulePreviewItem,
  type PRTeamConfig,
  type PRTeamProfile,
  type PRTriggerRule,
  type PRTriggerRuleConfig,
} from '@farmslot/protocol';

import { writeAtomicText } from '../core/atomic-json.js';
import { GatewayMethodError } from '../core/method-error.js';
import { freezeStoreState } from '../core/store-snapshot.js';
import { publishPRAutomationResources } from '../resources/pr-automation-changes.js';
import {
  assertReviewWorkspaceAdmissionOpen,
  reviewWorkspaceRetirementPending,
  useReviewWorkspaceStorage,
  waitForReviewWorkspaceRetirements,
} from '../review-workspaces/storage-use.js';
import {
  matchesPrincipalOwner,
  principalIdentityKey,
  principalOwnerStamp,
} from '../security/work-originator.js';

import { admitRuleAction, withdrawRuleActions } from './actions.js';
import { appendIntentArchive, intentArchiveFile, slimTerminalIntents } from './intent-archive.js';
import {
  contributionBlockedReason,
  reconcileReviewIntent,
  reviewIntentId,
  reviewSubjectRevision,
  sameReviewPurpose,
  setReviewContribution,
  updateReviewDisplay,
} from './intents.js';
import { type PRRecheckSource, retainRecheckVersion } from './recheck.js';
import { decodePRRuleStore } from './store-schema.js';
import { applyReviewSubmission, createReviewSubmission } from './submissions.js';

export interface PRRuleStoreData {
  version: 1;
  teams: PRTeamProfile[];
  rules: PRTriggerRule[];
  intents: PRReviewIntent[];
  submissions?: PRReviewSubmission[];
  actions?: PRRuleActionRecord[];
}

type PRReloadResult =
  | { kind: 'published'; changed: boolean }
  | { kind: 'deferred'; prs: MonitoredPRIdentity[] };

type ScanSubjects = PRTriggerRule['scan']['subjects'];

/**
 * Subjects as the store keeps them: false flags and empty lists are left out, so the thousands
 * of scanned PRs that matched nothing cost only their revision in every store transaction.
 */
function compactScanSubjects(subjects: ScanSubjects): ScanSubjects {
  const compact: ScanSubjects = {};
  for (const [key, subject] of Object.entries(subjects)) {
    const entry: ScanSubjects[string] = { revision: subject.revision };
    if (subject.matched) entry.matched = true;
    if (subject.admitted) entry.admitted = true;
    if (subject.admittedActions?.length) entry.admittedActions = subject.admittedActions;
    if (subject.actionIds && Object.keys(subject.actionIds).length)
      entry.actionIds = subject.actionIds;
    if (subject.deferredActions?.length) entry.deferredActions = subject.deferredActions;
    compact[key] = entry;
  }
  return compact;
}

/**
 * The document with every rule's subjects compact, including rules no scan will rewrite (a
 * disabled rule keeps its last scan): a store written before compact subjects is compacted on
 * load, and its next commit writes the compact form.
 */
function compactStoreSubjects(data: PRRuleStoreData): PRRuleStoreData {
  return {
    ...data,
    rules: data.rules.map((rule) => ({
      ...rule,
      scan: { ...rule.scan, subjects: compactScanSubjects(rule.scan.subjects) },
    })),
  };
}

export class PRRuleStore {
  async scheduleWebhookRefresh(
    expected: Pick<PRRuleStoreData, 'teams' | 'rules'>,
    matchedRuleIds: string[],
    authorized: (ownerId: string, generation?: number) => boolean,
    relevantRuleIds: string[],
  ): Promise<boolean> {
    const revisions = (data: Pick<PRRuleStoreData, 'teams' | 'rules'>) => [
      data.teams.map((team) => [team.id, team.revision]).sort(),
      data.rules.map((rule) => [rule.id, rule.revision, rule.enabled]).sort(),
    ];
    return this.change((data) => {
      if (!isDeepStrictEqual(revisions(data), revisions(expected))) return false;
      const permitted = new Map(
        data.rules.map((rule) => [rule.id, authorized(rule.ownerId, rule.ownerGeneration ?? 0)]),
      );
      const uncertain = data.rules.some(
        (rule) => relevantRuleIds.includes(rule.id) && !permitted.get(rule.id),
      );
      const now = new Date().toISOString();
      for (const rule of data.rules)
        if (matchedRuleIds.includes(rule.id) && permitted.get(rule.id)) rule.scan.nextScanAt = now;
      return !uncertain;
    });
  }
  private pending: Promise<unknown> = Promise.resolve();
  private sourceUnavailable = false;
  private sourceFailure: string | undefined;
  private validatedRetirementReload = false;
  private writesPending = 0;
  get admissionPending(): boolean {
    return this.writesPending > 0;
  }
  /** JSON text of `data`, as written to the file. Drafts and whole-store copies parse it. */
  private text: string;
  /** Fresh clocks stay private until a substantive commit publishes them. */
  private observedText: string;
  private observedData: PRRuleStoreData;
  private constructor(
    private readonly file: string,
    private data: PRRuleStoreData,
  ) {
    freezeStoreState(data);
    this.text = JSON.stringify(data);
    this.observedText = this.text;
    this.observedData = data;
  }

  static async load(file: string): Promise<PRRuleStore> {
    let contents: string;
    try {
      contents = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // No rule store exists before the first profile is saved; other load failures are fatal.
      return new PRRuleStore(file, { version: 1, teams: [], rules: [], intents: [] });
    }
    const data = compactStoreSubjects(decodePRRuleStore(JSON.parse(contents)));
    const deferred = data.intents.some(
      (intent) =>
        ['held', 'needs-configuration', 'queued', 'running'].includes(intent.status) &&
        reviewWorkspaceRetirementPending(intent.pr),
    );
    const store = new PRRuleStore(
      file,
      deferred
        ? {
            ...data,
            intents: data.intents.filter((intent) => !reviewWorkspaceRetirementPending(intent.pr)),
          }
        : data,
    );
    if (deferred) {
      // Runs hydrate durable retirement claims before this store loads. Same-PR drafts
      // could not have been accepted before those claims; preserve every other intent.
      store.validatedRetirementReload = true;
      void store.reloadFromFile().catch((error) => {
        // A detached startup reload may lose its source while waiting. Refuse reads and
        // cleanup with a retained diagnostic until a later valid source reload recovers.
        store.validatedRetirementReload = false;
        store.sourceUnavailable = true;
        store.sourceFailure = error instanceof Error ? error.message : String(error);
        publishPRAutomationResources();
      });
    }
    return store;
  }

  /** Existing source watchers call this after an external atomic configuration write. */
  reloadFromFile(): Promise<boolean> {
    this.writesPending += 1;
    const operation = async () => {
      for (;;) {
        const result: PRReloadResult = await useReviewWorkspaceStorage(async () => {
          // Decode under the mutation queue. Only unreadable or invalid source latches unavailable.
          let data: PRRuleStoreData;
          try {
            const text = await readFile(this.file, 'utf8');
            // The watcher also reports this store's own writes. Text equal to the committed state
            // was validated before it was written, so it is not parsed and compared again.
            data =
              text === this.text
                ? this.data
                : compactStoreSubjects(decodePRRuleStore(JSON.parse(text)));
          } catch (error) {
            this.validatedRetirementReload = false;
            this.sourceFailure = error instanceof Error ? error.message : String(error);
            if (!this.sourceUnavailable) {
              this.sourceUnavailable = true;
              publishPRAutomationResources();
            }
            throw error;
          }
          const prs = data.intents
            .filter((intent) =>
              ['held', 'needs-configuration', 'queued', 'running'].includes(intent.status),
            )
            .map((intent) => intent.pr);
          if (prs.some(reviewWorkspaceRetirementPending)) {
            // This valid replacement is not admitted. Ordinary reads/actions stay blocked;
            // cleanup can still see the last accepted intents and finish its earlier claim.
            this.validatedRetirementReload = true;
            return { kind: 'deferred', prs };
          }
          for (const pr of prs) assertReviewWorkspaceAdmissionOpen(pr);
          // A file that changed only in formatting keeps the committed state: readers keep sharing
          // the same snapshot, and it is not frozen again.
          const dataChanged = data !== this.data && !isDeepStrictEqual(data, this.data);
          const changed = this.sourceUnavailable || this.validatedRetirementReload || dataChanged;
          if (dataChanged) {
            this.data = freezeStoreState(data);
            this.text = JSON.stringify(data);
            this.observedText = this.text;
            this.observedData = this.data;
          }
          this.sourceUnavailable = false;
          this.sourceFailure = undefined;
          this.validatedRetirementReload = false;
          if (changed) publishPRAutomationResources();
          return { kind: 'published', changed };
        });
        if (result.kind === 'published') return result.changed;
        await waitForReviewWorkspaceRetirements(result.prs);
        // Read again after settlement. Never publish a snapshot held across an asynchronous wait.
      }
    };
    const result = this.pending.then(operation, operation).finally(() => {
      this.writesPending -= 1;
    });
    // Retain bytes for diagnostics, but refuse reads/actions until a valid reload clears the latch.
    this.pending = result;
    return result;
  }

  /** Recovery bookkeeping may use accepted data while a validated replacement remains unadmitted. */
  snapshotForRetention(): PRRuleStoreData {
    if (!this.validatedRetirementReload) this.assertReadable();
    return JSON.parse(this.text);
  }

  private assertReadable(): void {
    if (this.sourceUnavailable)
      throw new GatewayMethodError(
        'SOURCE_UNAVAILABLE',
        `PR rule source is unavailable; repair it before reading or acting${this.sourceFailure ? ': ' + this.sourceFailure : ''}`,
      );
    if (this.validatedRetirementReload)
      throw new GatewayMethodError(
        'REVIEW_WORKSPACE_CLEANUP_PENDING',
        'PR rule source is waiting for review workspace cleanup',
      );
  }

  snapshot(): PRRuleStoreData;
  snapshot<Result>(select: (data: Readonly<PRRuleStoreData>) => Result): Result;
  snapshot<Result>(select?: (data: Readonly<PRRuleStoreData>) => Result): PRRuleStoreData | Result {
    this.assertReadable();
    // The committed state is frozen: readers share it, and one that changes a value copies it.
    return select ? select(this.data) : this.data;
  }

  /** Other authority loss keeps a contribution held so restored authority admits it unchanged. */
  async withdrawReplacedContributions(
    replaced: (ownerId: string, generation: number) => boolean,
  ): Promise<void> {
    if (
      !this.data.intents.some((intent) =>
        intent.contributions.some(
          (source) => source.eligible && replaced(source.ownerId, source.ownerGeneration ?? 0),
        ),
      )
    )
      return;
    await this.change(async (data) => {
      for (const intent of data.intents) {
        for (const source of intent.contributions)
          if (source.eligible && replaced(source.ownerId, source.ownerGeneration ?? 0))
            source.eligible = false;
        await reconcileReviewIntent(intent, data.teams);
      }
    });
  }
  list(ownerId: string): PRRuleStoreData {
    this.assertReadable();
    return structuredClone({
      version: 1,
      teams: this.data.teams.filter((item) => matchesPrincipalOwner(item, ownerId)),
      rules: this.data.rules.filter((item) => matchesPrincipalOwner(item, ownerId)),
      submissions: this.data.submissions?.filter((item) => matchesPrincipalOwner(item, ownerId)),
      actions: this.data.actions?.filter((item) => matchesPrincipalOwner(item, ownerId)),
      intents: this.data.intents
        .filter((item) =>
          item.contributions.some((source) => matchesPrincipalOwner(source, ownerId)),
        )
        .map((item) => ({
          ...item,
          contributions: item.contributions.filter((source) =>
            matchesPrincipalOwner(source, ownerId),
          ),
        })),
    });
  }
  team(id: string, ownerId: string): PRTeamProfile {
    this.assertReadable();
    const team = this.data.teams.find(
      (item) => item.id === id && matchesPrincipalOwner(item, ownerId),
    );
    if (!team) throw new Error('Team profile not found');
    return structuredClone(team);
  }
  rule(id: string, ownerId: string): PRTriggerRule {
    this.assertReadable();
    const rule = this.data.rules.find(
      (item) => item.id === id && matchesPrincipalOwner(item, ownerId),
    );
    if (!rule) throw new Error('Rule not found');
    return structuredClone(rule);
  }

  intent(id: string): PRReviewIntent | undefined {
    this.assertReadable();
    return structuredClone(this.data.intents.find((item) => item.id === id));
  }

  /** Committed intents by id, built once per committed version; the first of an id wins. */
  private intentIndex?: { data: PRRuleStoreData; byId: Map<string, PRReviewIntent> };

  /**
   * The committed intent, frozen and shared like `snapshot()`: callers only read it. The same
   * answer as `snapshot((data) => data.intents.find((item) => item.id === id))`, without the scan.
   */
  committedIntent(id: string): PRReviewIntent | undefined {
    this.assertReadable();
    if (this.intentIndex?.data !== this.data) {
      const byId = new Map<string, PRReviewIntent>();
      for (const item of this.data.intents) if (!byId.has(item.id)) byId.set(item.id, item);
      this.intentIndex = { data: this.data, byId };
    }
    return this.intentIndex.byId.get(id);
  }

  action(id: string): PRRuleActionRecord | undefined {
    this.assertReadable();
    return structuredClone(this.data.actions?.find((item) => item.id === id));
  }

  actionIsCurrent(id: string): boolean {
    this.assertReadable();
    const action = this.data.actions?.find((item) => item.id === id);
    if (!action?.current || action.status !== 'pending') return false;
    const rule = this.data.rules.find((item) => item.id === action.ruleId);
    const team = this.data.teams.find((item) => item.id === action.teamId);
    const subject = rule?.scan.subjects[monitoredPRKey(action.subject.pr)];
    return (
      !!rule?.enabled &&
      !rule.scan.error &&
      rule.revision === action.ruleRevision &&
      team?.revision === action.teamRevision &&
      subject?.matched === true &&
      subject.revision === action.sourceRevision &&
      !!subject.admittedActions?.includes(action.kind)
    );
  }

  validatePendingAction(
    expected: PRRuleActionRecord,
    item: PRRulePreviewItem | undefined,
    authorized: () => boolean,
  ): Promise<boolean> {
    return this.change((data) => {
      const action = data.actions?.find((action) => action.id === expected.id);
      if (
        !authorized() ||
        !action ||
        !this.actionIsCurrent(action.id) ||
        action.ruleRevision !== expected.ruleRevision ||
        action.teamRevision !== expected.teamRevision ||
        action.sourceRevision !== expected.sourceRevision
      )
        return false;
      if (
        !item ||
        item.match.state !== 'match' ||
        reviewSubjectRevision(item) !== action.sourceRevision
      ) {
        action.status = 'withdrawn';
        action.current = false;
        action.error = 'PR facts changed before delivery; a fresh scan will reconsider the match';
        const rule = data.rules.find((rule) => rule.id === action.ruleId);
        if (rule) rule.scan.nextScanAt = new Date().toISOString();
      } else {
        action.subject = structuredClone(item.subject);
        action.reasons = [...item.match.reasons];
        if (action.kind === 'notify') action.status = 'applied';
        delete action.error;
        delete action.nextValidationAt;
      }
      action.updatedAt = new Date().toISOString();
      return action.current;
    });
  }

  completeAction(id: string, result: { monitorId: string } | { error: string }): Promise<void> {
    return this.change((data) => {
      const action = data.actions?.find((item) => item.id === id);
      if (!action) throw new Error('Rule action not found');
      if ('monitorId' in result) {
        action.monitorId = result.monitorId;
        action.status = 'applied';
        delete action.error;
        delete action.nextValidationAt;
      } else if (action.status !== 'withdrawn') {
        action.error = result.error;
        action.nextValidationAt = new Date(Date.now() + 60_000).toISOString();
      }
      action.updatedAt = new Date().toISOString();
    });
  }

  acknowledgeAction(id: string, principalId: string, canRead: () => boolean): Promise<void> {
    return this.change((data) => {
      const action = data.actions?.find((item) => item.id === id && item.kind === 'notify');
      if (!action || !canRead()) throw new Error('Notification is unavailable');
      action.acknowledgedBy[principalIdentityKey(principalId)] ??= new Date().toISOString();
    });
  }

  submission(id: string, ownerId: string): PRReviewSubmission {
    this.assertReadable();
    const found = this.data.submissions?.find(
      (item) => item.id === id && matchesPrincipalOwner(item, ownerId),
    );
    if (!found) throw new Error('Review request not found');
    return structuredClone(found);
  }
  submit(
    ownerId: string,
    request: PRReviewRequest,
    sourceReview?: import('@farmslot/protocol').PRQaSourceReview,
    accepted?: import('@farmslot/protocol').AcceptedReviewRequest,
  ): Promise<PRReviewSubmission> {
    assertPRReviewRequest(request);
    const frozen = structuredClone([request, sourceReview, accepted] as const);
    return this.change((data) => createReviewSubmission(data, ownerId, ...frozen));
  }
  cancelSubmission(
    ownerId: string,
    id: string,
    revision: number,
    assertMutable?: (intentId: string) => void,
  ): Promise<PRReviewSubmission> {
    return this.change(async (data) => {
      const submission = data.submissions?.find(
        (item) => item.id === id && matchesPrincipalOwner(item, ownerId),
      );
      if (!submission || submission.revision !== revision)
        throw new Error('Review request changed or is unavailable; refresh before cancelling');
      const linked = data.intents.find((item) => item.id === submission.intentId);
      if (linked) assertMutable?.(linked.id);
      if (linked?.runId || linked?.status === 'running')
        throw new Error('Use the linked run controls after review execution starts');
      if (submission.cancelledAt) return submission;
      submission.cancelledAt = new Date().toISOString();
      submission.updatedAt = submission.cancelledAt;
      submission.revision += 1;
      for (const intent of data.intents) {
        for (const source of intent.contributions)
          if (source.submissionId === id) source.eligible = false;
        await reconcileReviewIntent(intent, data.teams);
      }
      return submission;
    });
  }
  applySubmission(
    ownerId: string,
    id: string,
    revision: number,
    teamRevision: number,
    result: { item: PRRulePreviewItem } | { error: string },
  ): Promise<PRReviewSubmission> {
    const copy = structuredClone(result);
    return this.change(
      (data) => applyReviewSubmission(data, ownerId, id, revision, teamRevision, copy),
      { kind: 'submission', id },
    );
  }

  decideReview(
    id: string,
    ownerId: string,
    action: 'accept' | 'defer',
    assertMutable?: (intentId: string) => void,
  ): Promise<PRReviewIntent> {
    return this.change(async (data) => {
      const intent = data.intents.find(
        (item) =>
          item.id === id &&
          item.contributions.some((source) => matchesPrincipalOwner(source, ownerId)),
      );
      if (!intent) throw new Error('Review intent not found');
      assertMutable?.(intent.id);
      if (['running', 'completed', 'failed'].includes(intent.status))
        throw new Error('Use the linked run controls for a review that has already started');
      const owned = intent.contributions.filter(
        (source) => matchesPrincipalOwner(source, ownerId) && source.eligible,
      );
      if (!owned.length) throw new Error('No current matching rule authorizes this review');
      if (action === 'accept') {
        const unnecessary = owned.map(contributionBlockedReason).find(Boolean);
        if (unnecessary) throw new Error(unnecessary);
        delete intent.dispatchHold;
      }
      for (const source of owned) {
        const rule = data.rules.find((item) => item.id === source.ruleId);
        const submission = data.submissions?.find((item) => item.id === source.submissionId);
        const team = data.teams.find((item) => item.id === source.teamId);
        if (
          (source.ruleId !== undefined
            ? !rule?.enabled || rule.scan.error || rule.revision !== source.ruleRevision
            : !submission ||
              submission.error ||
              submission.revision !== source.submissionRevision) ||
          team?.revision !== source.teamRevision
        )
          throw new Error('Rule observations changed or are stale; scan before accepting');
        if (action === 'accept') {
          source.acceptedAt = new Date().toISOString();
          delete source.deferredAt;
        } else {
          source.deferredAt = new Date().toISOString();
          delete source.acceptedAt;
        }
      }
      intent.updatedAt = new Date().toISOString();
      await reconcileReviewIntent(intent, data.teams);
      return intent;
    });
  }

  updateDispatch(
    id: string,
    patch: Pick<
      Partial<PRReviewIntent>,
      'queueItemId' | 'runId' | 'status' | 'waitingReason' | 'reviewedSha' | 'dispatchHold'
    >,
  ): Promise<PRReviewIntent> {
    const update = structuredClone(patch);
    return this.change((data) => {
      const intent = data.intents.find((item) => item.id === id);
      if (!intent) throw new Error('Review intent not found');
      const fields = [
        'queueItemId',
        'runId',
        'status',
        'waitingReason',
        'reviewedSha',
        'dispatchHold',
      ] as const;
      if (fields.some((field) => field in update && intent[field] !== update[field])) {
        Object.assign(intent, update);
        intent.updatedAt = new Date().toISOString();
      }
      return intent;
    });
  }

  saveTeam(
    ownerId: string,
    config: PRTeamConfig,
    id?: string,
    revision?: number,
    notificationPrincipalGenerations?: Record<string, number>,
  ): Promise<PRTeamProfile> {
    assertPRTeamConfig(config);
    const requested = structuredClone(config);
    return this.change(async (data) => {
      const existing = id
        ? data.teams.find((item) => item.id === id && matchesPrincipalOwner(item, ownerId))
        : undefined;
      if (id && (!existing || existing.revision !== revision))
        throw new Error('Team profile changed or is unavailable; refresh before editing');
      const now = new Date().toISOString();
      const team: PRTeamProfile = {
        ...(notificationPrincipalGenerations && Object.keys(notificationPrincipalGenerations).length
          ? { notificationPrincipalGenerations: structuredClone(notificationPrincipalGenerations) }
          : {}),
        id: existing?.id ?? randomUUID(),
        ownerId,
        ...principalOwnerStamp(ownerId),
        revision: (existing?.revision ?? 0) + 1,
        config: requested,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      data.teams = data.teams.filter((item) => item.id !== team.id).concat(team);
      for (const rule of data.rules.filter((item) => item.config.teamId === team.id)) {
        rule.scan.nextScanAt = now;
        if (
          existing &&
          !isDeepStrictEqual(
            [
              existing.config.account,
              existing.config.sources,
              existing.config.predicate,
              existing.config.githubTeams,
            ],
            [
              team.config.account,
              team.config.sources,
              team.config.predicate,
              team.config.githubTeams,
            ],
          )
        )
          rule.scan.rebasePending = true;
        withdrawRuleActions(data, rule.id);
      }
      // A saved profile cannot leave old constraints eligible while reconciliation is pending.
      for (const intent of data.intents) {
        if (intent.status === 'completed' || intent.status === 'failed') continue;
        for (const contribution of intent.contributions)
          if (contribution.teamId === team.id) contribution.eligible = false;
        await reconcileReviewIntent(intent, data.teams);
      }
      return team;
    });
  }

  saveRule(
    ownerId: string,
    config: PRTriggerRuleConfig,
    id?: string,
    revision?: number,
  ): Promise<PRTriggerRule> {
    assertPRTriggerRuleConfig(config);
    const requested = structuredClone(config);
    return this.change(async (data) => {
      if (
        !data.teams.some(
          (item) => item.id === config.teamId && matchesPrincipalOwner(item, ownerId),
        )
      )
        throw new Error('Team profile not found');
      const existing = id
        ? data.rules.find((item) => item.id === id && matchesPrincipalOwner(item, ownerId))
        : undefined;
      if (id && (!existing || existing.revision !== revision))
        throw new Error('Rule changed or is unavailable; refresh before editing');
      if (existing && existing.config.teamId !== config.teamId)
        throw new Error('Create a new rule to change its team');
      const now = new Date().toISOString();
      const rule: PRTriggerRule = {
        id: existing?.id ?? randomUUID(),
        ownerId,
        ...principalOwnerStamp(ownerId),
        revision: (existing?.revision ?? 0) + 1,
        config: requested,
        enabled: existing?.enabled ?? false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        scan: existing
          ? {
              ...existing.scan,
              nextScanAt: now,
              rebasePending:
                existing.scan.rebasePending ||
                !isDeepStrictEqual(existing.config.predicate, config.predicate),
            }
          : { baselinePending: true, backfillRequested: false, subjects: {} },
      };
      data.rules = data.rules.filter((item) => item.id !== rule.id).concat(rule);
      withdrawRuleActions(data, rule.id);
      for (const intent of data.intents) {
        if (intent.status === 'completed' || intent.status === 'failed') continue;
        for (const contribution of intent.contributions)
          if (contribution.ruleId === rule.id) contribution.eligible = false;
        await reconcileReviewIntent(intent, data.teams);
      }
      return rule;
    });
  }

  setEnabled(
    ownerId: string,
    id: string,
    revision: number,
    enabled: boolean,
    backfill: boolean,
    expectedTeamRevision?: number,
    activationPreview?: PRRulePreview,
    authorized: () => boolean = () => true,
  ): Promise<PRTriggerRule> {
    const baseline = activationPreview && structuredClone(activationPreview);
    return this.change(async (data) => {
      if (!authorized())
        throw new Error('Activation authority or source generation changed; preview again');
      const rule = data.rules.find(
        (item) => item.id === id && matchesPrincipalOwner(item, ownerId),
      );
      if (!rule || rule.revision !== revision)
        throw new Error('Rule changed or is unavailable; refresh before editing');
      if (
        expectedTeamRevision !== undefined &&
        data.teams.find((team) => team.id === rule.config.teamId)?.revision !== expectedTeamRevision
      )
        throw new Error('Team profile changed during activation; preview again');
      if (
        baseline &&
        (!baseline.complete ||
          baseline.ruleId !== rule.id ||
          baseline.ruleRevision !== rule.revision ||
          baseline.teamId !== rule.config.teamId ||
          baseline.teamRevision !==
            data.teams.find((team) => team.id === rule.config.teamId)?.revision)
      )
        throw new Error('Activation preview changed; preview again');
      const wasEnabled = rule.enabled;
      if (enabled && !wasEnabled && baseline && !backfill) {
        rule.scan.subjects = compactScanSubjects(
          Object.fromEntries(
            baseline.items.map((item) => [
              monitoredPRKey(item.subject.pr),
              { revision: reviewSubjectRevision(item), matched: item.match.state === 'match' },
            ]),
          ),
        );
        rule.scan.rebasePending = false;
      }
      rule.enabled = enabled;
      rule.revision += 1;
      rule.updatedAt = new Date().toISOString();
      if (enabled) {
        rule.scan.nextScanAt = rule.updatedAt;
        rule.scan.baselinePending = !wasEnabled && (!baseline || backfill);
        rule.scan.backfillRequested = backfill;
      } else {
        withdrawRuleActions(data, rule.id);
        rule.scan.backfillRequested = false;
        for (const intent of data.intents) {
          if (intent.status === 'completed' || intent.status === 'failed') continue;
          for (const contribution of intent.contributions)
            if (contribution.ruleId === id) contribution.eligible = false;
          await reconcileReviewIntent(intent, data.teams);
        }
      }
      return rule;
    });
  }

  applyPreview(
    ownerId: string,
    input: PRRulePreview,
    authorized: () => boolean = () => true,
    targetPRKey?: string,
  ): Promise<boolean> {
    const preview = structuredClone(input);
    const apply = async (data: PRRuleStoreData) => {
      const rule = data.rules.find(
        (item) => item.id === preview.ruleId && matchesPrincipalOwner(item, ownerId),
      );
      const team = data.teams.find(
        (item) => item.id === preview.teamId && matchesPrincipalOwner(item, ownerId),
      );
      if (
        !authorized() ||
        !rule?.enabled ||
        rule.revision !== preview.ruleRevision ||
        team?.revision !== preview.teamRevision
      )
        return false;
      if (targetPRKey) {
        if (preview.items.some((item) => monitoredPRKey(item.subject.pr) !== targetPRKey))
          throw new Error('Targeted observation contains another PR');
        if (
          !data.intents.some(
            (intent) =>
              monitoredPRKey(intent.pr) === targetPRKey &&
              intent.contributions.some((source) => source.ruleId === rule.id && source.eligible),
          )
        )
          return false;
      } else {
        rule.scan.sourceProgress = preview.sourceProgress;
        rule.scan.checkedAt = preview.checkedAt;
        rule.scan.nextScanAt = new Date(
          preview.sourceProgress?.nextAttemptAt
            ? Date.parse(preview.sourceProgress.nextAttemptAt)
            : Date.parse(preview.checkedAt) + rule.config.pollIntervalMs,
        ).toISOString();
      }
      if (!preview.complete) {
        if (!targetPRKey)
          rule.scan.error = preview.sourceErrors.join('; ') || 'Source coverage is incomplete';
        return false;
      }
      if (!targetPRKey) {
        delete rule.scan.error;
        delete rule.scan.admissionWarning;
      }
      const reviewAction = rule.config.actions.find((action) => action.kind === 'review');
      const eligible = new Set<string>(
        targetPRKey
          ? data.intents
              .filter(
                (intent) =>
                  monitoredPRKey(intent.pr) !== targetPRKey &&
                  intent.contributions.some(
                    (source) => source.ruleId === rule.id && source.eligible,
                  ),
              )
              .map((intent) => intent.id)
          : [],
      );
      const currentActions = new Set<string>();
      const subjects: PRTriggerRule['scan']['subjects'] = {};
      let admissions = 0;
      for (const item of preview.items) {
        const key = monitoredPRKey(item.subject.pr);
        const revision = reviewSubjectRevision(item);
        const previous = rule.scan.subjects[key];
        const matched = item.match.state === 'match';
        subjects[key] = {
          revision,
          matched,
          admitted: false,
          admittedActions: [],
          actionIds: {},
          deferredActions: matched
            ? (previous?.deferredActions ?? []).filter((kind) =>
                rule.config.actions.some((action) => action.kind === kind),
              )
            : [],
        };
        if (!matched) continue;
        let subjectCharged = false;
        const clearDeferred = (kind: 'notify' | 'monitor' | 'review') => {
          subjects[key].deferredActions = subjects[key].deferredActions!.filter(
            (entry) => entry !== kind,
          );
        };
        const reserveAdmission = (kind: 'notify' | 'monitor' | 'review') => {
          if (subjectCharged) return true;
          if (admissions >= rule.config.maxAdmissionsPerScan) {
            if (!subjects[key].deferredActions!.includes(kind))
              subjects[key].deferredActions!.push(kind);
            return false;
          }
          subjectCharged = true;
          admissions += 1;
          return true;
        };
        const changed =
          !rule.scan.baselinePending &&
          !rule.scan.rebasePending &&
          (!previous || previous.revision !== revision);
        for (const action of rule.config.actions) {
          if (targetPRKey || action.kind === 'review') continue;
          if (
            !rule.scan.backfillRequested &&
            (rule.scan.baselinePending ||
              (!changed && !previous?.admittedActions?.includes(action.kind)))
          )
            continue;
          const actionId = admitRuleAction(
            data,
            team,
            rule,
            item,
            revision,
            action,
            preview.checkedAt,
            () => reserveAdmission(action.kind),
            !changed &&
              !rule.scan.backfillRequested &&
              !rule.scan.baselinePending &&
              !!previous?.admittedActions?.includes(action.kind),
            previous?.actionIds?.[action.kind],
            preview.sourceProgress?.resumed === true ||
              !!(
                preview.sourceProgress?.oldestObservationAt &&
                Date.now() - Date.parse(preview.sourceProgress.oldestObservationAt) >
                  rule.config.pollIntervalMs
              ),
          );
          if (actionId) {
            currentActions.add(actionId);
            subjects[key].admittedActions!.push(action.kind);
            subjects[key].actionIds![action.kind] = actionId;
            clearDeferred(action.kind);
          }
        }
        if (!reviewAction) continue;
        const state = item.subject.facts.state;
        const draft = item.subject.facts.draft;
        // Notification/monitoring predicates can include draft or closed PRs. Review execution cannot.
        if (
          state?.state !== 'known' ||
          state.value !== 'open' ||
          draft?.state !== 'known' ||
          draft.value !== false
        ) {
          clearDeferred('review');
          continue;
        }
        let round = 1;
        let id = reviewIntentId(item);
        // An old review id may already name full-live review. Keep that record's identity
        // and allocate a separate generation for a newly requested static review.
        while (data.intents.some((entry) => entry.id === id && !sameReviewPurpose(entry, item))) {
          id = reviewIntentId(item, ++round);
        }
        let intent =
          data.intents.find((entry) => entry.id === id) ??
          data.intents.find(
            (entry) =>
              entry.reviewProfile === item.reviewProfile &&
              monitoredPRKey(entry.pr) === key &&
              entry.headSha === item.subject.headSha &&
              sameReviewPurpose(entry, item),
          );
        if (intent?.status === 'completed' || intent?.status === 'failed') continue;
        const existing = intent?.contributions.find((source) => source.ruleId === rule.id);
        const hasPreviousReview = data.intents.some(
          (entry) =>
            (entry.status === 'completed' || entry.status === 'running') &&
            entry.reviewProfile === item.reviewProfile &&
            sameReviewPurpose(entry, item) &&
            monitoredPRKey(entry.pr) === key &&
            entry.headSha !== item.subject.headSha &&
            entry.contributions.some((source) => source.ruleId === rule.id),
        );
        if (
          !rule.scan.backfillRequested &&
          (rule.scan.baselinePending || (!previous?.admitted && !changed))
        )
          continue;
        if (
          !existing &&
          hasPreviousReview &&
          !rule.config.rereviewOnHeadChange &&
          !rule.scan.backfillRequested
        )
          continue;
        const needsAdmission =
          !existing || (!existing.eligible && (rule.scan.backfillRequested || !previous?.admitted));
        if (needsAdmission && !reserveAdmission('review')) continue;
        if (!intent) {
          intent = {
            id,
            round,
            pr: item.subject.pr,
            headSha: item.subject.headSha,
            reviewProfile: item.reviewProfile,
            status: 'held',
            contributions: [],
            createdAt: preview.checkedAt,
            updatedAt: preview.checkedAt,
          };
          data.intents.push(intent);
        }
        updateReviewDisplay(intent, item);
        const contribution: PRReviewContribution = {
          reviewObservation: item.subject.reviewObservation,
          ruleId: rule.id,
          ruleRevision: rule.revision,
          teamId: team.id,
          teamRevision: team.revision,
          ownerId,
          ...(rule.ownerGeneration !== undefined ? { ownerGeneration: rule.ownerGeneration } : {}),
          reasons: item.match.reasons,
          project: item.project,
          execution: item.execution,
          review: item.review,
          policySources: item.policySources,
          reviewPurpose: item.reviewPurpose,
          autoStart: reviewAction.autoStart,
          eligible: true,
          configurationErrors: item.configurationErrors,
          acceptedAt:
            existing?.ruleRevision === rule.revision && existing.teamRevision === team.revision
              ? existing.acceptedAt
              : undefined,
          deferredAt:
            existing?.ruleRevision === rule.revision && existing.teamRevision === team.revision
              ? existing.deferredAt
              : undefined,
        };
        setReviewContribution(intent, contribution);
        intent.updatedAt = preview.checkedAt;
        eligible.add(intent.id);
        subjects[key].admitted = true;
        subjects[key].admittedActions!.push('review');
        clearDeferred('review');
      }
      for (const intent of data.intents) {
        if (intent.status === 'completed' || intent.status === 'failed') continue;
        if (!eligible.has(intent.id))
          for (const source of intent.contributions)
            if (source.ruleId === rule.id) source.eligible = false;
        await reconcileReviewIntent(intent, data.teams);
      }
      if (targetPRKey) return true;
      rule.scan.subjects = compactScanSubjects(subjects);
      if (Object.values(subjects).some((subject) => subject.deferredActions?.length))
        rule.scan.admissionWarning =
          'Admission limit reached; preview and request backfill for remaining matches';
      withdrawRuleActions(data, rule.id, currentActions);
      rule.scan.baselinePending = false;
      rule.scan.rebasePending = false;
      rule.scan.backfillRequested = false;
      return true;
    };
    return this.change(apply, { kind: 'rule', id: input.ruleId });
  }

  /** Scheduler clocks may be newer than the published, versioned list. */
  nextScanAt(ruleId: string): string | undefined {
    this.assertReadable();
    return this.observedData.rules.find((rule) => rule.id === ruleId)?.scan.nextScanAt;
  }

  private change<T>(
    mutate: (data: PRRuleStoreData) => T | Promise<T>,
    recheck?: PRRecheckSource,
  ): Promise<T> {
    this.writesPending += 1;
    const operation = async () =>
      useReviewWorkspaceStorage(async () => {
        this.assertReadable();
        // Parsing the committed text is several times cheaper than cloning the store, and
        // comparing texts says whether the transaction changed what the file holds.
        const draft: PRRuleStoreData = JSON.parse(this.observedText);
        const changed = await mutate(draft);
        const now = Date.now();
        const archived = slimTerminalIntents(draft.intents, now);
        decodePRRuleStore(draft);
        for (const intent of draft.intents)
          if (['held', 'needs-configuration', 'queued', 'running'].includes(intent.status))
            assertReviewWorkspaceAdmissionOpen(intent.pr);
        const observationOnly = recheck
          ? retainRecheckVersion(this.observedData, draft, recheck)
          : false;
        // Admission callers need the retained version, not the transient refresh increment.
        const result = structuredClone(changed);
        const text = JSON.stringify(draft);
        if (text === this.observedText) return result;
        if (observationOnly) {
          this.observedData = freezeStoreState(JSON.parse(text));
          this.observedText = text;
          return result;
        }
        // Full records reach the archive before the store keeps only their stubs: a failure in
        // between leaves a duplicate there, never a loss.
        await appendIntentArchive(intentArchiveFile(this.file), archived, now);
        await writeAtomicText(this.file, text);
        // Committed state is exactly what a restart would load: no keys the file drops.
        this.data = freezeStoreState(JSON.parse(text));
        this.text = text;
        this.observedData = this.data;
        this.observedText = text;
        publishPRAutomationResources();
        return result;
      });
    // Each failure reaches its caller without publishing a partial transaction; later calls can retry.
    const result = this.pending.then(operation, operation).finally(() => {
      this.writesPending -= 1;
    });
    this.pending = result;
    return result;
  }
}
