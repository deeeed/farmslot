import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import type {
  AgentRole,
  QuickAskConfig,
  TaskProgressResult,
  TmuxWorkerRef,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';
import type {
  nativeWorkerTabs,
  NativeWorkerViewTarget,
  OperatorMessageInput,
} from '@farmslot/review-dispatch';

import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type { TerminalAttachment, TerminalAttachmentQueue } from '../terminal-attachment-model.js';
import type { TerminalAttachPhase } from '../terminal-view-attach-model.js';
import type {
  TerminalTargetIdentity,
  terminalTargetParams,
  TerminalTargetPayload,
  TerminalTargetState,
} from '../terminal-view-model.js';
import type { TerminalOutputFilter } from '../terminal-view-queries.js';
import type {
  TerminalMode,
  TmuxWindowSummary,
  WorkerWindowTab,
} from '../terminal-view-renderers.js';
import type { TerminalWheelScrollController } from '../terminal-view-scroll.js';

import type { TerminalInputCoalescer } from './input-coalescer.js';

// Early role-pane failures can fall back to the current slot terminal.
export const ROLE_PANE_FAST_FAIL_MS = 3000;
export const TMUX_LIST_POLL_MS = 15000;
export const TMUX_LIST_ERROR_BACKOFF_MS = 30000;
// Coalesce Lit prop batches (slotId/runId/role) into one subscribe/unsubscribe cycle.
export const TARGET_CHANGE_DEBOUNCE_MS = 50;

export interface TerminalViewHost {
  slotId: string;
  role: AgentRole | '';
  contextId: string;
  runId: string;
  workerRefJson: string;
  workerWindows?: WorkerWindowTab[];
  compact: boolean;
  quietChrome: boolean;
  nativeWorkers: ReturnType<typeof nativeWorkerTabs>;
  fileLinks: boolean;
  nativeWorker?: NativeWorkerViewTarget;
  bareSession: boolean;
  canAttachWorker?: (ref: TmuxWorkerRef) => boolean;

  _lifecycle: string;
  _agent: string;
  _runner: string;
  _model: string;
  _taskId: string;
  _summary: string;
  _inputText: string;
  _connected: boolean;
  _taskMarkdown: string;
  _mode: TerminalMode;
  _attachPhase: TerminalAttachPhase;
  _exited: boolean;
  _reconnecting: boolean;
  _recoveryMessage: string;
  _postmortem: boolean;
  _retiredTarget: boolean;
  _lastSubscribeError: string;
  _subscribeOkAt: number;
  _tmuxWindows: TmuxWindowSummary[];
  _renaming: boolean;
  _renameValue: string;
  _selectMode: boolean;
  _hasSelection: boolean;
  _copyToast: string;
  _attachments: TerminalAttachment[];
  _dragActive: boolean;

  _termContainer: HTMLDivElement;
  _inputField: HTMLInputElement;

  _terminal?: Terminal;
  _fitAddon?: FitAddon;
  _unsubData?: () => void;
  _unsubSlot?: () => void;
  _unsubMode?: () => void;
  _unsubConn?: () => void;
  _unsubExit?: () => void;
  _resizeObserver?: ResizeObserver;
  _xtermDataDisposable?: { dispose(): void };
  _xtermSelectionDisposable?: { dispose(): void };
  _selectionCopyTimer?: ReturnType<typeof setTimeout>;
  _copyToastTimer?: ReturnType<typeof setTimeout>;
  _instanceId: number;
  _dataCount: number;
  _resizeTimer?: ReturnType<typeof setTimeout>;
  _targetChangeTimer?: ReturnType<typeof setTimeout>;
  _tmuxPollTimer?: ReturnType<typeof setInterval>;
  _tmuxListInFlight: boolean;
  _tmuxListBackoffUntil: number;
  _ptyReady: boolean;
  /** Output that came before the terminal was ready. Null when there was too much to hold. */
  _earlyOutput: string[] | null;
  /** What the terminal is attached, or attaching, to and the size it asked for. */
  _attachment?: { identity: TerminalTargetIdentity; cols?: number; rows?: number };
  _paneDirectedInput: boolean;
  _outputFilter: TerminalOutputFilter;
  _wheelScrollController?: TerminalWheelScrollController;
  _wheelCaptureBound: boolean;
  _subscribeSeq: number;
  _ptySizeCommitSeq: number;
  _ptySizeCommitPromise?: Promise<void>;
  _ptyInputBound: boolean;
  _inputCoalescer?: TerminalInputCoalescer;
  _activeSubscribeIdentity: TerminalTargetIdentity | null;
  _activeSubscribePostmortem: boolean;
  _attachmentQueue?: TerminalAttachmentQueue;
  _dragDepth: number;
  _pasteCaptureBound: boolean;

  _workerParent: Node | null;
  _workerAttachDeferred: boolean;
  _retryWaitingForInventory: boolean;
  _pendingOperatorMessage: OperatorMessageInput | null;
  progressObservation: ResourceQueryState<TaskProgressResult>;
  readonly progressQuery: ResourceQueryController<TaskProgressResult>;
  _quickAskConfig: QuickAskConfig;
  _quickAsksOpen: boolean;

  readonly renderRoot: HTMLElement | DocumentFragment;
  readonly style: CSSStyleDeclaration;
  dispatchEvent(event: Event): boolean;
  _workerRef(): TmuxWorkerRef | null;
  _targetState(): TerminalTargetState;
  _hasTarget(): boolean;
  _targetLabel(): string;
  _targetParams(): ReturnType<typeof terminalTargetParams>;
  _matchesTarget(p: TerminalTargetPayload): boolean;
  _attachAgain(): void;
  _log(action: string, detail?: string): void;
  _warn(action: string, err: unknown): void;
}
