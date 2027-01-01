// ADR-080 Part A: Internal types and principal scope helpers for the workbench projection.
import type {
  CopilotRuntimeSession,
  NativeSessionSummary,
  PRMonitor,
  Run,
  SessionTmuxLink,
  SlotStatus,
  WorkbenchAttention,
  WorkbenchLeaseSummary,
  WorkbenchPrPreview,
  WorkbenchRecord,
  WorkbenchRowKey,
  WorkbenchSearchMetadata,
} from '@farmslot/protocol';

import type { SessionLinksRecord } from '../native-control/session-links-store.js';
import type { TmuxInventory } from '../native-control/session-tmux-links.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

import type { MonitoredPrLink } from './pr-branches.js';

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
  tmux: TmuxInventory;
  capabilitySnapshot: RuntimeCapabilityStoreSnapshot;
  prMonitors: readonly PRMonitor[];
  slots: readonly SlotStatus[];
  workGraphBySessionKey?: ReadonlyMap<string, { workGraphId: string; afkEnvelopeId?: string }>;
  scope: WorkbenchPrincipalScope;
}

export interface WorkbenchProjectedItem {
  record: WorkbenchRecord;
  /** Every linked pane; a row carries only the count. Empty when redacted. */
  tmuxLinks: readonly SessionTmuxLink[];
  /** A tmux session with nothing but idle shell prompts; `All` shows it only to a search. */
  idleShell?: boolean;
  /** Raw owner principal id for scoping/redaction checks. */
  ownerPrincipalId?: string;
  /** Unbounded search/detail metadata kept in memory for query matching (never serialized on list rows). */
  searchMeta: WorkbenchSearchMetadata;
}

export interface WorkbenchProjectionSnapshot {
  revision: string;
  items: WorkbenchProjectedItem[];
  byKey: Map<WorkbenchRowKey, WorkbenchProjectedItem>;
  leasesByRunId: Map<string, WorkbenchLeaseSummary[]>;
  prCiByKey: Map<string, WorkbenchPrPreview['ci']>;
  prBranchByKey: ReadonlyMap<string, MonitoredPrLink>;
}

/** Run inputs indexed once per projection, so each row is a lookup. */
export interface WorkbenchRunIndexes {
  leasesByRunId: ReadonlyMap<string, WorkbenchLeaseSummary[]>;
  prCiByKey: ReadonlyMap<string, WorkbenchPrPreview['ci']>;
  slots: ReadonlyMap<string, SlotStatus>;
  quarantineByRunId: ReadonlyMap<string, WorkbenchAttention>;
}

export function isForeignPrincipal(
  ownerPrincipalId: string | undefined,
  scope: WorkbenchPrincipalScope,
): boolean {
  if (!scope.ownedPrincipalIds || !ownerPrincipalId) return false;
  return !scope.ownedPrincipalIds.has(ownerPrincipalId);
}
