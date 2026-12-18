import type {
  CopilotRuntimeSession,
  CopilotStatusResult,
  NativeSessionInfo,
  NativeSessionListResult,
  RunListResult,
  RunListRow,
  SessionGroupMode,
  TmuxWorkerListResult,
  TmuxWorkerRef,
  TmuxWorkerSummary,
  TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { AppState } from '../../../state.js';
import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type {
  LayoutMode,
  NativeSessionPaneRef,
  SessionTransportFilter,
  WorkerPaneFilter,
} from '../split-view-model.js';

import type { SessionAttentionFilter } from './attention-model.js';
import type { SessionTintId } from './session-tint.js';
import type { SessionSearchController } from './session-tree-renderers.js';

export const waitForCurrentWorkerInventory = () => false;

export interface TerminalSplitViewHost {
  initialSlot: string;
  initialRun: string;
  _selectedRuns: string[];
  _runs: RunListRow[];
  _selectedContexts: Record<string, string>;
  _availableSlots: string[];
  _selectedSlots: string[];
  _selectedWorkers: TmuxWorkerRef[];
  _selectedNativeSessions: NativeSessionPaneRef[];
  _layout: LayoutMode;
  _draggingPane: string | null;
  /** Render cache: first-render order of live panes, so a reorder never moves their DOM. */
  _paneMountOrder: string[];
  /** Per-session tint keyed by pane key (`native:<node>:<id>`, `run:<id>`, ...). */
  _sessionTints: Record<string, SessionTintId>;
  _tintPickerOpen: string | null;
  _expandedPane: string | null;
  _hydrating: boolean;
  _tmuxWorkers: TmuxWorkerSummary[];
  _workerWatchItems: TmuxWorkerWatchItem[];
  _workerListError: string;
  /** `#sessions` search text, persisted as `sessionQuery`. */
  _workerSearch: string;
  _sessionGroup: SessionGroupMode;
  readonly _sessionSearch: SessionSearchController;
  _endingSession: string | null;
  _endSessionError: string;
  _workerPaneFilter: WorkerPaneFilter;
  _transportFilter: SessionTransportFilter;
  _showClosedNative: boolean;
  _sessionsCatalogExpanded: boolean;
  _attentionFilter: SessionAttentionFilter;
  _attentionNow?: number;
  _nativeSessions: NativeSessionInfo[];
  _copilotSession: CopilotRuntimeSession | null;
  _localGatewayMachine?: string;
  _nativePanesRestoredFromUrl: boolean;
  _workerObservation: ResourceQueryState<TmuxWorkerListResult>;
  _workerOwner?: string;
  _workerConnection?: string | number;
  _workerInventoryVerified: boolean;
  _workerSessions: Set<string>;
  _workerNodesWithoutObservation: Set<string>;
  _renderedWorkerScope?: string;
  _workerAgeTimer?: ReturnType<typeof setInterval>;
  _globalFilters: AppState['globalFilters'];
  readonly activeRunsQuery: ResourceQueryController<RunListResult>;
  readonly copilotQuery: ResourceQueryController<CopilotStatusResult>;
  readonly nativeSessionsQuery: ResourceQueryController<NativeSessionListResult>;
  readonly workerQuery: ResourceQueryController<TmuxWorkerListResult>;
  readonly _hasCurrentWorkerSession: (ref: TmuxWorkerRef) => boolean;
  readonly isConnected: boolean;
  readonly renderRoot: HTMLElement | DocumentFragment;
  requestUpdate(): void;
}
