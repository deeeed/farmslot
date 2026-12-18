// ADR-080 Part A: Internal types and principal scope helpers for the workbench projection.
import type {
  CopilotRuntimeSession,
  NativeSessionSummary,
  PRMonitor,
  Run,
  SlotStatus,
  TmuxWorkerSummary,
  WorkbenchLeaseSummary,
  WorkbenchPrPreview,
  WorkbenchRecord,
  WorkbenchRowKey,
} from '@farmslot/protocol';

import type { SessionLinksRecord } from '../native-control/session-links-store.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

export interface WorkbenchPrincipalScope {
  /** Authenticated caller principal id, if any. */
  callerPrincipalId?: string;
  /**
   * Principal ids owned/accessible without foreign redaction (the caller's own principal plus
   * delegated standalone native owners when the caller is a standalone admin).
   */
  ownedPrincipalIds?: ReadonlySet<string>;
  /** Whether the caller is authorized to execute attention actions right now. */
  callerAuthorized: boolean;
}

export interface WorkbenchProjectionInputs {
  revision: string;
  runs: readonly Run[];
  sessionLinks: readonly SessionLinksRecord[];
  liveNativeSessions: readonly NativeSessionSummary[];
  copilotSession: CopilotRuntimeSession | null;
  tmuxWorkers: readonly TmuxWorkerSummary[];
  capabilitySnapshot: RuntimeCapabilityStoreSnapshot;
  prMonitors: readonly PRMonitor[];
  slots: readonly SlotStatus[];
  workGraphBySessionKey?: ReadonlyMap<string, { workGraphId: string; afkEnvelopeId?: string }>;
  scope: WorkbenchPrincipalScope;
}

export interface WorkbenchProjectedItem {
  record: WorkbenchRecord;
  /** Raw owner principal id for scoping/redaction checks. */
  ownerPrincipalId?: string;
  /** Unbounded search/detail metadata kept in memory for query matching (never serialized on list rows). */
  searchMeta: WorkbenchSearchMetadata;
}

export interface WorkbenchSearchMetadata {
  project?: string;
  repo?: string;
  branch?: string;
  laneLabel?: string;
  openingPrompt?: string;
  parentSessionId?: string;
  prs: Array<{ host: string; repo: string; number: number }>;
  tickets: string[];
  runIds: string[];
  dropIds: string[];
  stateBucket: 'active' | 'closed';
  claimIds: string[];
  leaseRoles: Array<'holder' | 'waiter'>;
}

export interface WorkbenchProjectionSnapshot {
  revision: string;
  items: WorkbenchProjectedItem[];
  byKey: Map<WorkbenchRowKey, WorkbenchProjectedItem>;
  leasesByRunId: Map<string, WorkbenchLeaseSummary[]>;
  prCiByKey: Map<string, WorkbenchPrPreview['ci']>;
}

export function isForeignPrincipal(
  ownerPrincipalId: string | undefined,
  scope: WorkbenchPrincipalScope,
): boolean {
  if (!scope.ownedPrincipalIds || !ownerPrincipalId) return false;
  return !scope.ownedPrincipalIds.has(ownerPrincipalId);
}
