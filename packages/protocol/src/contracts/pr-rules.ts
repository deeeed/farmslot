import type {
  MonitoredPRIdentity,
  PRExecutionProfile,
  PRMonitorPolicy,
  PRSourceAccount,
} from './pr-monitoring.js';
import type { ReviewMode, ReviewRequestContext } from './runs.js';

/** Review mode plus host-owned publication and QA controls. */
export interface PRReviewOptions {
  mode: ReviewMode;
  /** Request policy and reviewer lineage provenance, aligned with execution model rows. */
  reviewContext?: ReviewRequestContext;
  workflow?: 'review' | 'qa';
  /** Publish the static verdict to its PR after authority/head checks. Omitted inherits defaults. */
  publishReview?: boolean;
  /** Explicitly skip the operator review gate. Defaults to false. */
  autoFinish?: boolean;
  qaProfileId?: string;
  qaInputs?: Record<string, import('./qa.js').QaInput>;
}

export const DEFAULT_PR_REVIEW_OPTIONS: Readonly<PRReviewOptions> = {
  mode: 'cold',
  workflow: 'review',
};

export function prReviewWorkflow(options?: PRReviewOptions): 'review' | 'qa' {
  return options?.workflow ?? 'review';
}

/** A stable purpose key keeps runtime QA distinct from static review of the same head. */
export function prReviewPurpose(options?: PRReviewOptions): string {
  if (prReviewWorkflow(options) === 'review') return 'review';
  function canonical(value: import('./qa.js').QaInput): import('./qa.js').QaInput {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      );
    }
    return value;
  }
  return JSON.stringify(['qa', options?.qaProfileId ?? null, canonical(options?.qaInputs ?? {})]);
}

export function samePRReviewOptions(a?: PRReviewOptions, b?: PRReviewOptions): boolean {
  const left = a ?? DEFAULT_PR_REVIEW_OPTIONS;
  const right = b ?? DEFAULT_PR_REVIEW_OPTIONS;
  return (
    left.mode === right.mode &&
    (left.reviewContext?.freshChain === true) === (right.reviewContext?.freshChain === true) &&
    JSON.stringify(left.reviewContext?.reviewLineages ?? null) ===
      JSON.stringify(right.reviewContext?.reviewLineages ?? null) &&
    (left.publishReview === true) === (right.publishReview === true) &&
    (left.autoFinish === true) === (right.autoFinish === true) &&
    prReviewPurpose(left) === prReviewPurpose(right)
  );
}

export type PRRuleField =
  | 'repository'
  | 'author'
  | 'state'
  | 'draft'
  | 'base-branch'
  | 'head-branch'
  | 'labels'
  | 'changed-paths'
  | 'author-teams'
  | 'project-memberships'
  | { projectId: string; fieldId: string; valueType: 'text' | 'number' | 'date' | 'single-select' };

export type PRRuleValue = string | number | boolean | string[] | null;

export type PRRulePredicate =
  | { kind: 'all' | 'any'; items: PRRulePredicate[] }
  | { kind: 'not'; item: PRRulePredicate }
  | {
      kind: 'compare';
      field: PRRuleField;
      operator:
        | 'equals'
        | 'one-of'
        | 'contains-any'
        | 'contains-all'
        | 'glob'
        | 'greater-than'
        | 'less-than'
        | 'is-set';
      value: PRRuleValue;
    };

export type PRRuleFact =
  | { state: 'known'; value: PRRuleValue }
  | { state: 'unknown'; reason: string };

/** Observed GitHub review state for one configured account; cannot authorize execution. */
export interface PRReviewObservation {
  observedAt: string;
  headSha: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  decision: string | null;
  reviewer: string;
  requested: boolean;
  review: { state: string; commit: string | null; submittedAt: string | null } | null;
}

export interface PRRuleSubject {
  pr: MonitoredPRIdentity;
  headSha: string;
  title: string;
  observedAt: string;
  /** Keyed with prRuleFieldKey; Project option IDs remain distinct from their display names. */
  facts: Record<string, PRRuleFact>;
  sourceReasons?: string[];
  reviewObservation?: PRReviewObservation;
  /** Supplemental display observations; not changes that authorize rule admission. */
  reviewPolicyFacts?: {
    approvalCount?: number;
    providerReviewDecision?: string;
    lastActivityAt?: string;
  };
}

export interface PRRuleMatch {
  state: 'match' | 'no-match' | 'unknown';
  reasons: string[];
}

export type PRRuleSource =
  | { kind: 'repository'; repo: string }
  | {
      kind: 'github-project';
      projectId: string;
      label: string;
      url?: string;
      importedView?: PRImportedProjectView;
    };

export type PRProjectFilterTerm = { text: string } & (
  | { kind: 'predicate'; predicate: PRRulePredicate; manuallyMapped?: boolean }
  | { kind: 'constant'; value: boolean }
  | { kind: 'unmapped'; reason: string }
);

/** A reviewed snapshot of view filters. Later edits to the GitHub view require another import. */
export interface PRImportedProjectView {
  number: number;
  name: string;
  filter: string;
  terms: PRProjectFilterTerm[];
}

export interface PRProjectField {
  id: string;
  name: string;
  dataType: string;
  options?: Array<{ id: string; name: string }>;
}

export interface PRProjectCatalog {
  id: string;
  title: string;
  url: string;
  fields: PRProjectField[];
}

export interface PRRepositoryReviewPolicy {
  repo: string;
  project?: string;
  reviewProfile: string;
  review?: PRReviewOptions;
  execution?: PRExecutionProfile;
  excludedLabels: string[];
  approvalTarget?: number;
  staleAfterDays?: number;
}

export interface PRTeamConfig {
  name: string;
  account: PRSourceAccount;
  sources: PRRuleSource[];
  predicate: PRRulePredicate;
  repositories: PRRepositoryReviewPolicy[];
  execution?: PRExecutionProfile;
  review?: PRReviewOptions;
  /** GitHub membership checks are limited to these explicit org/team slugs. */
  githubTeams: string[];
  /** Audience selection never grants gateway or repository access. */
  notificationPrincipalIds: string[];
}

export interface PRTeamProfile {
  id: string;
  ownerId: string;
  ownerGeneration?: number;
  notificationPrincipalGenerations?: Record<string, number>;
  revision: number;
  config: PRTeamConfig;
  createdAt: string;
  updatedAt: string;
}

export type PRRuleAction =
  | { kind: 'notify' }
  | { kind: 'monitor'; policy: PRMonitorPolicy; pollIntervalMs?: number }
  | {
      kind: 'review';
      autoStart: boolean;
      execution?: PRExecutionProfile;
      review?: PRReviewOptions;
    };

export interface PRTriggerRuleConfig {
  name: string;
  teamId: string;
  predicate: PRRulePredicate;
  actions: PRRuleAction[];
  pollIntervalMs: number;
  maxAdmissionsPerScan: number;
  rereviewOnHeadChange: boolean;
}

export interface PRRuleSourceProgress {
  id: string;
  startedAt: string;
  oldestObservationAt?: string;
  completedAt?: string;
  pages: number;
  items: number;
  pendingConnections: number;
  requestsThisAttempt: number;
  resumed: boolean;
  nextAttemptAt?: string;
}

export interface PRRuleScanState {
  sourceProgress?: PRRuleSourceProgress;
  baselinePending: boolean;
  /** Changed source/fact configuration needs a new baseline, while already-admitted work is revalidated. */
  rebasePending?: boolean;
  backfillRequested: boolean;
  checkedAt?: string;
  nextScanAt?: string;
  error?: string;
  admissionWarning?: string;
  /**
   * Baseline revisions prevent enabling/editing a rule from silently backfilling old matches.
   * The store writes each subject compactly: an absent `matched` or `admitted` is false, and an
   * absent list or map is empty.
   */
  subjects: Record<
    string,
    {
      revision: string;
      matched?: boolean;
      admitted?: boolean;
      admittedActions?: Array<PRRuleAction['kind']>;
      actionIds?: Partial<Record<'notify' | 'monitor', string>>;
      deferredActions?: Array<PRRuleAction['kind']>;
    }
  >;
}

/** Durable non-worker actions. Completed monitor enrollment never changes an existing policy. */
export interface PRRuleActionRecord {
  id: string;
  kind: 'notify' | 'monitor';
  requiresFreshValidation?: boolean;
  nextValidationAt?: string;
  ownerId: string;
  ownerGeneration?: number;
  ruleId: string;
  ruleRevision: number;
  ruleName: string;
  teamId: string;
  teamRevision: number;
  teamName: string;
  account: PRSourceAccount;
  subject: PRRuleSubject;
  sourceRevision: string;
  reasons: string[];
  project?: string;
  monitorPolicy?: PRMonitorPolicy;
  monitorPollIntervalMs?: number;
  current: boolean;
  status: 'pending' | 'applied' | 'withdrawn';
  monitorId?: string;
  error?: string;
  acknowledgedBy: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

/** Audience-filtered attention, independent of optional push delivery. */
export interface PRRuleNotification {
  id: string;
  teamId: string;
  pr: MonitoredPRIdentity;
  headSha: string;
  title: string;
  teamName: string;
  ruleName: string;
  reasons: string[];
  current: boolean;
  createdAt: string;
  acknowledgedAt?: string;
}

export interface PRTriggerRule {
  id: string;
  ownerId: string;
  ownerGeneration?: number;
  revision: number;
  config: PRTriggerRuleConfig;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  scan: PRRuleScanState;
}

export interface PRReviewRequest {
  /** Link QA to an owned completed static review; the gateway freezes and verifies its head. */
  sourceReviewRunId?: string;
  teamId: string;
  pr: MonitoredPRIdentity;
  idempotencyKey: string;
  autoStart: boolean;
  execution?: PRExecutionProfile;
  review?: PRReviewOptions;
  /** Display/audit references only; these never confer execution authority. */
  source: { client: string; reference?: string; requester?: string };
}

export interface PRReviewSubmission {
  sourceReview?: PRQaSourceReview;
  /** The held request this submission accepted; absent for the owner's own submissions. */
  accepted?: import('./member.js').AcceptedReviewRequest;
  id: string;
  ownerId: string;
  ownerGeneration?: number;
  revision: number;
  request: PRReviewRequest;
  intentId?: string;
  /** Gateway-frozen execution boundary at submission, before provider reads. */
  priorExecutionIds?: string[];
  checkedAt?: string;
  error?: string;
  cancelledAt?: string;
  /** An acceptance whose commit or team policy changed. It never runs, even if they change back. */
  supersededAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Gateway-owned provenance, never accepted as part of a client request. */
export interface PRQaSourceReview {
  runId: string;
  headSha: string;
}

/** Gateway-derived correspondence between configured QA inputs and resolved farm defaults. */
export interface PRReviewPurposeResolution {
  configured: string;
  resolved: string;
}

export type PRReviewContribution = {
  policySources?: import('./config.js').PRWorkflowDefaultSources;
  sourceReview?: PRQaSourceReview;
  reviewObservation?: PRReviewObservation;
  /** Gateway-derived: whose held request this contribution serves. */
  requestedBy?: import('./member.js').PRReviewRequester;
  /** The requester's note, only when the owner included it. */
  requesterNote?: string;
  teamId: string;
  teamRevision: number;
  ownerId: string;
  ownerGeneration?: number;
  reasons: string[];
  project?: string;
  execution?: PRExecutionProfile;
  review?: PRReviewOptions;
  reviewPurpose?: PRReviewPurposeResolution;
  autoStart: boolean;
  eligible: boolean;
  configurationErrors: string[];
  acceptedAt?: string;
  deferredAt?: string;
} & (
  | { ruleId: string; ruleRevision: number; submissionId?: never; submissionRevision?: never }
  | { submissionId: string; submissionRevision: number; ruleId?: never; ruleRevision?: never }
);

export interface PRReviewIntent {
  id: string;
  /** Display metadata from discovery; absent on older saved intents. */
  title?: string;
  author?: string;
  /** Explicit resubmission after execution starts creates another round for this head/profile. */
  round?: number;
  pr: MonitoredPRIdentity;
  headSha: string;
  reviewProfile: string;
  status:
    | 'held'
    | 'needs-configuration'
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'withdrawn';
  contributions: PRReviewContribution[];
  createdAt: string;
  updatedAt: string;
  waitingReason?: string;
  queueItemId?: string;
  runId?: string;
  reviewedSha?: string;
  dispatchHold?: string;
}

export interface PRRulePreviewItem {
  sourceReview?: PRQaSourceReview;
  policySources?: import('./config.js').PRWorkflowDefaultSources;
  subject: PRRuleSubject;
  match: PRRuleMatch;
  project?: string;
  reviewProfile: string;
  execution?: PRExecutionProfile;
  review?: PRReviewOptions;
  reviewPurpose?: PRReviewPurposeResolution;
  configurationErrors: string[];
  actionErrors?: Partial<Record<PRRuleAction['kind'], string[]>>;
  /** Supplemental team policy observations; never merge authority. */
  policySummary?: string[];
}

export interface PRRulePreview {
  sourceProgress?: PRRuleSourceProgress;
  teamId: string;
  teamRevision: number;
  ruleId: string;
  ruleRevision: number;
  checkedAt: string;
  complete: boolean;
  sourceErrors: string[];
  ignoredItems: number;
  items: PRRulePreviewItem[];
}
