// ADR-080 Part A: Unified `#sessions` workbench entity contracts, row projection, and view fields.
import type { NativeSessionCapabilities, NativeSessionEvent } from '../rpc/native-session.js';
import { isNativeSessionId, type NativeSessionWorkLinks } from '../rpc/native-session-links.js';
import type { NativeSessionObservableWork } from '../rpc/native-session-observable-work.js';
import {
  nativeSessionHasPendingRequest,
  type NativeSessionPendingRequestSignal,
} from '../rpc/native-session-supervision.js';
import type { SessionTmuxLinkView } from '../rpc/native-session-tmux-links.js';
import { viewChoiceField, type ViewStateField, viewTextField } from '../surfaces/view-state.js';

import type { DecisionAction } from './runs/decisions.js';
import type { RunStatus } from './runs/status.js';
import type { RuntimeCapabilityClaimScope } from './runtime-capabilities.js';

export type WorkbenchEntityKind = 'run' | 'native' | 'terminal';

export type WorkbenchEntityRef =
  | { entity: 'run'; runId: string }
  | { entity: 'native'; executionNodeId: string; sessionId: string }
  | { entity: 'terminal'; executionNodeId: string; tmuxSession: string };

/** URL/list key only. Never an authority, never a lease owner. */
export type WorkbenchRowKey =
  | `run:${string}`
  | `native:${string}/${string}`
  | `terminal:${string}/${string}`;

export const WORKBENCH_ROW_ARCHETYPES = [
  'native-chat',
  'run',
  'terminal',
  'lead',
  'copilot',
] as const;
export type WorkbenchRowArchetype = (typeof WORKBENCH_ROW_ARCHETYPES)[number];

export type WorkbenchExecutionState =
  | 'starting'
  | 'active'
  | 'idle'
  | 'closed'
  | 'failed'
  | 'unknown';

/**
 * Projects a native session's lifecycle state onto a workbench row execution state.
 * Transient `waiting` without an unanswered request (ordinary send or queued-message handoff)
 * and `idle` with actively queued input both project as `active`, while genuine unanswered
 * requests stay `idle` beside their `pending-request` attention badge.
 */
export function nativeSessionWorkbenchExecutionState(
  session: (NativeSessionPendingRequestSignal & { queuedCount?: number }) | undefined,
  fallbackState?: string,
): WorkbenchExecutionState {
  const state = session?.state ?? fallbackState;
  if (state === 'running' || state === 'active') return 'active';
  if (state === 'starting') return 'starting';
  if (state === 'waiting') {
    return session && nativeSessionHasPendingRequest(session) ? 'idle' : 'active';
  }
  if (state === 'idle') {
    return (session?.queuedCount ?? 0) > 0 ? 'active' : 'idle';
  }
  if (state === 'failed') return 'failed';
  if (state === 'closed' || state === 'closing') return 'closed';
  return 'unknown';
}

export interface WorkbenchExecutionRef {
  transport: 'native' | 'tmux';
  executionNodeId: string;
  sessionId?: string;
  generation?: string;
  tmuxSession?: string;
  /** The session's main pane, so a client can open its terminal. Absent from older gateways. */
  tmuxTarget?: string;
  tmuxWindow?: string;
  tmuxPane?: string;
  state: WorkbenchExecutionState;
}

export type WorkbenchLeaseWindowState =
  | 'queued'
  | 'reserved'
  | 'installing'
  | 'ready'
  | 'closing'
  | 'closed'
  | 'quarantined';

export interface WorkbenchLeaseSummary {
  claimId: string;
  /** Shared resource alias, never a foreign owner detail. */
  label: string;
  role: 'holder' | 'waiter';
  windowState?: WorkbenchLeaseWindowState;
  position?: number;
  manual: boolean;
  since: string;
}

export const WORKBENCH_ATTENTION_REASONS = [
  'pending-request',
  'gate',
  'decision',
  'blocked',
  'device-quarantined',
  'manual-hold-contended',
] as const;
export type WorkbenchAttentionReason = (typeof WORKBENCH_ATTENTION_REASONS)[number];

/** Typed target: carries the authoritative id the resolution RPC needs, rechecked on submit. */
export type WorkbenchAttentionAction =
  | {
      kind: 'native-request';
      executionNodeId: string;
      sessionId: string;
      generation: string;
      requestId: string;
    }
  | { kind: 'run-gate'; runId: string; gateId: string }
  | { kind: 'decision'; decisionId: string }
  | { kind: 'quarantine'; claimId: string; handoffId: string; epoch: number };

export interface WorkbenchAttention {
  reason: WorkbenchAttentionReason;
  since: string;
  action?: WorkbenchAttentionAction;
}

/** What the operator decides on, read live with the entity. Never on a list row. */
export type WorkbenchAttentionDetail =
  | {
      kind: 'native-request';
      /** The request as its host recorded it, with the proposed tool action. */
      event: NativeSessionEvent;
      capabilities: Pick<NativeSessionCapabilities, 'approvals' | 'questions'>;
    }
  | {
      kind: 'run-decision';
      title: string;
      description: string;
      /**
       * Empty when the decision carries material the operator has to review (a PR package, review
       * findings, evidence): those are answered on the run page, which shows and binds it.
       */
      actions: DecisionAction[];
    }
  | { kind: 'quarantine'; device: string; reason: string };

export interface WorkbenchPrPreview {
  repo: string;
  number: number;
  ci?: 'pass' | 'fail' | 'pending';
}

export interface WorkbenchLeadRole {
  childCount: number;
  descendantAttention: number;
  workGraphId?: string;
  afkEnvelopeId?: string;
}

export interface WorkbenchRecordLinks {
  prs: WorkbenchPrPreview[];
  prCount: number;
  ticketCount: number;
  runCount: number;
  dropCount: number;
}

export interface WorkbenchRecordLayers {
  passive: {
    failingChecks: number;
    /** The live chat's log size. */
    journalBytes?: number;
    diff?: { files: number; added: number; removed: number; observedAt: string };
  };
  task?: {
    completedSteps: number;
    totalSteps: number;
    signal?: string;
    acProven?: number;
    acTotal?: number;
    observedAt: string;
  };
  /** The live chat's Observable Work unit. Its named steps come with the session itself. */
  observableWork?: Omit<NativeSessionObservableWork, 'steps'>;
  run?: {
    runId: string;
    status: RunStatus;
    familyId?: string;
    stage?: string;
    gate?: string;
  };
}

/** Compact list row obeying A5.5 byte bounds (<= 2 kB p99, <= 4 kB hard cap). */
export interface WorkbenchRecord {
  key: WorkbenchRowKey;
  ref: WorkbenchEntityRef;
  archetype: WorkbenchRowArchetype;
  title: string;
  roles: {
    lead?: WorkbenchLeadRole;
    copilot?: true;
  };
  current?: WorkbenchExecutionRef;
  /** Live executions; for a terminal row, the panes of its tmux session. */
  executionCount: number;
  /** ADR-079 hierarchy or verified `Run.origin` only (never bare `workLinks.runIds`). */
  parentKey?: WorkbenchRowKey;
  links: WorkbenchRecordLinks;
  tmuxLinkCount: number;
  /** `rootPath` is never included in list rows; fetch via `workbench.get`. */
  workspace?: {
    slotId?: string;
    workspaceId?: string;
    project?: string;
    repo?: string;
    /** Bounded preview of linked PR repos other than the primary repo. */
    secondaryRepos?: string[];
    /** Exact secondary repo count when `secondaryRepos` is truncated. */
    secondaryRepoCount?: number;
    branch?: string;
  };
  attention: {
    direct?: WorkbenchAttention;
    descendantCount: number;
  };
  leases: WorkbenchLeaseSummary[];
  leasesOverflow: boolean;
  layers: WorkbenchRecordLayers;
  /** True when the entity belongs to another principal and sensitive fields were redacted. */
  foreignRedacted?: boolean;
  updatedAt: string;
  revision: string;
}

/** Gateway-verified origin stamped once on `Run` during `run.create`. */
export interface RunOrigin {
  executionNodeId: string;
  sessionId: string;
  sessionGeneration: string;
  principalId: string;
  verifiedAt: string;
}

export interface WorkbenchChildSummary {
  key: WorkbenchRowKey;
  title: string;
  archetype: WorkbenchRowArchetype;
  state: string;
  attentionReason?: WorkbenchAttentionReason;
}

export interface WorkbenchChecklistItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface WorkbenchAcLedgerItem {
  id: string;
  text: string;
  status: string;
}

export interface WorkbenchPrDetail {
  host: string;
  repo: string;
  number: number;
  url: string;
  ci?: 'pass' | 'fail' | 'pending';
  role?: string;
}

export interface WorkbenchEntityDetail {
  rootPath?: string;
  workLinks?: NativeSessionWorkLinks;
  /** Linked PR repos other than the primary repo, when the session spans multiple repos. */
  secondaryRepos?: string[];
  leases: WorkbenchLeaseSummary[];
  executions: WorkbenchExecutionRef[];
  children: WorkbenchChildSummary[];
  runDetail?: {
    project: string;
    ticketOrPr: string;
    flowType: string;
    lane: string;
    branch: string | null;
    slotId: string | null;
    origin?: RunOrigin;
    steps: Array<{ name: string; status: string; detail?: string }>;
  };
  checklist?: {
    completedSteps: number;
    totalSteps: number;
    signal?: string;
    items: WorkbenchChecklistItem[];
  };
  /** The chat's attached task: `bound` once a runner process has its directory (ADR-080 A4.1). */
  chatTask?: { source: string; attachedAt: string; bound: boolean };
  /** Linked panes with their liveness. Metadata only; a link never grants input (ADR-057). */
  tmuxLinks?: SessionTmuxLinkView[];
  attention?: WorkbenchAttentionDetail;
  acLedger?: {
    proven: number;
    total: number;
    items: WorkbenchAcLedgerItem[];
  };
  planSummary?: {
    workGraphId?: string;
    afkEnvelopeId?: string;
    childCount: number;
    descendantAttention: number;
  };
  diffSummary?: {
    files: number;
    added: number;
    removed: number;
    observedAt: string;
    branch?: string;
  };
  prs: WorkbenchPrDetail[];
  foreignRedacted?: boolean;
}

export type RuntimeCapabilityClaimOwnerView =
  | {
      redacted: false;
      kind: 'run' | 'native-session';
      rowKey: WorkbenchRowKey;
      label: string;
      slotId: string;
      runId?: string;
      executionNodeId?: string;
      sessionId?: string;
    }
  | {
      redacted: true;
      kind: 'run' | 'native-session';
      label: 'another principal';
    };

export interface RuntimeCapabilityClaimWaiterView {
  position: number;
  leaseId: string;
  slotId?: string;
  capabilityId: string;
  enqueuedAt: string;
  owner: RuntimeCapabilityClaimOwnerView;
}

export interface RuntimeCapabilityClaimEntry {
  /** Scoped group identity (`fleet:<id>`, `machine:<m>:<id>`, or `slot:<slot>:<id>`). */
  claimKey: string;
  claimId: string;
  label: string;
  scope: RuntimeCapabilityClaimScope;
  machine?: string;
  capabilityId: string;
  state: 'acquired' | 'acquiring' | 'releasing' | 'warm' | 'quarantined' | 'error';
  manual: boolean;
  since: string;
  holder?: RuntimeCapabilityClaimOwnerView;
  holders: RuntimeCapabilityClaimOwnerView[];
  waiters: RuntimeCapabilityClaimWaiterView[];
  totalWaiters: number;
  waitersTruncated: boolean;
}

export const WORKBENCH_ROW_PR_PREVIEW_MAX = 3;
export const WORKBENCH_ROW_LEASE_PREVIEW_MAX = 2;
export const WORKBENCH_ROW_P99_BYTES = 2048;
export const WORKBENCH_ROW_MAX_BYTES = 4096;
export const WORKBENCH_TITLE_MAX_CHARS = 160;
export const WORKBENCH_LIST_LIMIT_DEFAULT = 50;
export const WORKBENCH_LIST_LIMIT_MAX = 100;
export const RUNTIME_CAPABILITY_CLAIMS_LIMIT_DEFAULT = 25;
export const RUNTIME_CAPABILITY_CLAIMS_LIMIT_MAX = 50;
export const RUNTIME_CAPABILITY_CLAIM_WAITERS_DEFAULT = 10;
export const RUNTIME_CAPABILITY_CLAIM_WAITERS_MAX = 10;

export const WORKBENCH_FACETS = [
  'all',
  'needs-you',
  'runs',
  'chats',
  'tmux',
  'holding-device',
] as const;
export type WorkbenchFacet = (typeof WORKBENCH_FACETS)[number];

export const WORKBENCH_KIND_FILTERS = ['all', 'run', 'native', 'terminal'] as const;
export type WorkbenchKindFilter = (typeof WORKBENCH_KIND_FILTERS)[number];

export const WORKBENCH_INSPECTOR_PANES = [
  'chat',
  'terminal',
  'pipeline',
  'checklist',
  'ac-ledger',
  'children',
  'plan',
  'resources',
  'device',
  'diff-prs',
] as const;
export type WorkbenchInspectorPane = (typeof WORKBENCH_INSPECTOR_PANES)[number];

export const WORKBENCH_KIND_FIELD = viewChoiceField('kind', 'all', WORKBENCH_KIND_FILTERS);
/** Written even for `all`: an address with a facet is a workbench view, whatever the viewer's setting. */
export const WORKBENCH_FACET_FIELD: ViewStateField<WorkbenchFacet> = {
  ...viewChoiceField('facet', 'all', WORKBENCH_FACETS),
  write: (params, value) => params.set('facet', value),
};
export const WORKBENCH_SEL_FIELD = viewTextField('sel', '');
export const WORKBENCH_PANE_FIELD = viewChoiceField('pane', '', [
  '',
  ...WORKBENCH_INSPECTOR_PANES,
] as const);

/** tmux bounds no session name; past this its row would break `WORKBENCH_ROW_MAX_BYTES` anyway. */
const ROW_KEY_MAX = 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export function workbenchRowKey(ref: WorkbenchEntityRef): WorkbenchRowKey {
  if (ref.entity === 'run') return `run:${ref.runId}`;
  if (ref.entity === 'native') return `native:${ref.executionNodeId}/${ref.sessionId}`;
  return `terminal:${ref.executionNodeId}/${ref.tmuxSession}`;
}

export function parseWorkbenchRowKey(value: unknown): WorkbenchEntityRef | null {
  if (
    typeof value !== 'string' ||
    value.length > ROW_KEY_MAX ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return null;
  }
  if (value.startsWith('run:')) {
    const runId = value.slice('run:'.length);
    return SAFE_SEGMENT_RE.test(runId) ? { entity: 'run', runId } : null;
  }
  if (value.startsWith('native:')) {
    const body = value.slice('native:'.length);
    const slash = body.indexOf('/');
    if (slash <= 0 || slash !== body.lastIndexOf('/')) return null;
    const executionNodeId = body.slice(0, slash);
    const sessionId = body.slice(slash + 1);
    if (!SAFE_SEGMENT_RE.test(executionNodeId) || !isNativeSessionId(sessionId)) return null;
    return { entity: 'native', executionNodeId, sessionId };
  }
  if (value.startsWith('terminal:')) {
    const body = value.slice('terminal:'.length);
    const slash = body.indexOf('/');
    if (slash <= 0) return null;
    const executionNodeId = body.slice(0, slash);
    // tmux allows spaces, slashes and any script in a name; control characters are refused above.
    const tmuxSession = body.slice(slash + 1);
    if (!SAFE_SEGMENT_RE.test(executionNodeId) || !tmuxSession) return null;
    return { entity: 'terminal', executionNodeId, tmuxSession };
  }
  return null;
}

export function isWorkbenchRowKey(value: unknown): value is WorkbenchRowKey {
  return parseWorkbenchRowKey(value) !== null;
}
