import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import type { Draft, DraftStore } from '@farmslot/local-store/drafts';
import type {
  Diagnostic,
  GitBranchDiffFile,
  NodesListResult,
  PRReviewThread,
  QueueItem,
  ResourceListResult,
  Run,
  SlotActionSummary,
  SlotResource,
  SlotStatus,
  TaskLiveSpend,
  TaskProgressResult,
  TaskProgressStructured,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';
import type { ChecklistProgressStep } from '@farmslot/review-dispatch';

import { gateway } from '../../gateway-client.js';
import { type RecoveryPhase } from '../../utils/reconnect.js';
import { ConfirmActionTimer } from '../shared/confirm-action-model.js';
import { CopyFeedbackTimer } from '../shared/copy-feedback-model.js';
import type { PrepareProgressState } from '../shared/prepare-progress-model.js';
import { ReadNoticeDelay } from '../shared/read-notice-delay.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import type { FileEntry } from '../workspace/file-tree.js';
import { WorkspaceReads } from '../workspace/workspace-reads.js';

import type { SlotLayout } from './slot-view-ide.js';
import { slotViewWorkspaceReadRunId } from './slot-view-linked-run-model.js';
import type { SlotMediaView } from './slot-view-media-renderer.js';
import { type CheckResult, type EditorId, type GitData } from './slot-view-model.js';

export abstract class SlotViewState extends LitElement {
  abstract _handleGlobalKey(event: KeyboardEvent): void;

  @property() slotId = '';

  // Dev harness props (for isolated testing without gateway)
  @property({ attribute: false }) fileEntries: FileEntry[] = [];
  @property({ attribute: false }) gitData: GitData | null = null;
  @property({ attribute: false }) fileContents: Map<string, string> = new Map();
  @property({ attribute: false }) diffContents: Map<string, string> = new Map();

  // --- Slot detail state ---
  @state() _slot: SlotStatus | null = null;
  @state() _queueItems: readonly QueueItem[] = [];
  @state() _checks: CheckResult[] = [];
  @state() _loading = false;
  // _pendingConfirm gates the 3s double-click confirmation flow used by the
  // configured slot_actions render below (slot-header strip + resource panel).
  // The built-in lifecycle actions (Prepare/Release/Refresh/Recycle/Cleanup)
  // moved to <slot-actions-panel>, which manages its own confirm state.
  @state() _pendingConfirm: string | null = null;
  @state() _taskSteps: ChecklistProgressStep[] = [];
  @state() _taskProgress = 0;
  @state() _structuredProgress?: TaskProgressStructured;
  /** The viewed session's spend so far; kept across progress pushes that do not carry it. */
  @state() _liveSpend?: TaskLiveSpend;
  _liveSpendContext?: string;
  _taskProgressSource?: TaskProgressStructured;
  @state() _progressObservation: ResourceQueryState<TaskProgressResult> = { status: 'loading' };
  @state() _selectedAgentContextId = 'primary';
  _lastLinkedRunId: string | null = null;
  _lastLinkedRunActiveTaskFile: string | null = null;
  _lastLinkedRunReviewProgress: string | null = null;
  @state() _repoPath = '';
  @state() _editor: EditorId = 'cursor';

  // --- Workspace state ---
  /** Tabs, panes and position of the workbench. Files, tools and gates are its tabs. */
  abstract readonly _workbench: SlotLayout;
  /** The run whose tabs are shown in place of the slot's, or empty. */
  _workbenchRunId = '';
  /** Whether the slot's own run was known when the operator arrived. */
  _workbenchEntered = false;
  /** How each file on screen shows its media, by path. */
  @state() _media: ReadonlyMap<string, SlotMediaView> = new Map();
  @state() _liveEntries: FileEntry[] = [];
  @state() _liveGitData: GitData | null = null;
  @state() _liveFileContents = new Map<string, string>();
  /** The hash each file's current `fs.read` reported; absent when the host sends none. */
  @state() _liveFileHashes = new Map<string, string | undefined>();
  @state() _liveDiffContents = new Map<string, string>();
  @state() _wsLoading = false;
  @state() _wsError = '';
  @state() _recoveryPhase: RecoveryPhase = 'live';
  @state() _recoveryMessage = '';

  // --- Branch diff state ---
  @state() _branchDiffFiles: GitBranchDiffFile[] = [];
  @state() _branchDiffTestPatterns: readonly string[] | null = null;
  @state() _branchDiffBase = 'main';
  @state() _branchDiffHead = '';
  @state() _branchDiffTotalAdd = 0;
  @state() _branchDiffTotalDel = 0;
  @state() _branchDiffLoading = false;
  @state() _branchDiffError: string | null = null;
  /** Bumped on every slot switch — stales in-flight branch-diff completions (A→B→A safe). */
  _branchDiffGeneration = 0;
  @state() _branchDiffBranches: string[] = [];

  // --- Layout state ---
  @state() _sections: Record<string, boolean> = {
    source: true,
    info: true,
    actions: true,
    run: true,
    task: false,
  };
  @state() _runPanelOpen = false;

  // --- Search state ---
  @state() _searchMode: 'files' | 'content' = 'files';
  @state() _searchQuery = '';
  @state() _searchResults: Array<{ file: string; line: number; column: number; text: string }> = [];
  @state() _searchLoading = false;
  @state() _searchTruncated = false;
  @state() _saveFeedback: '' | 'saving' | 'saved' = '';
  /** The draft it is about: one save runs at a time, and two files can be on screen. */
  _saveFeedbackFor = '';

  // --- Editing (ADR-009 Amendment 1) ---
  _draftStore?: DraftStore;
  /** This slot's drafts the user may see: current ones, and read-only ones for an older run. */
  @state() _slotDrafts: Draft[] = [];
  /** Current-run drafts by path; the editor shows their edited content. */
  @state() _fileDrafts = new Map<string, Draft>();
  _draftRefresh = 0;
  /** The connection a draft may autosave on; restored and reconnected drafts are absent. */
  _autosaveArmed = new Map<string, number>();
  /** Drafts whose pause ended while another one was being saved. */
  readonly _autosaveWaiting = new Set<string>();
  readonly _autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the user last saved per draft identity, to tell a worker's later write apart. */
  _userSaves = new Map<string, { hash: string; content: string }>();
  /** By draft: two files on screen can each wait for a choice. */
  @state() _saveConflicts: ReadonlyMap<
    string,
    {
      path: string;
      mine: string;
      theirs?: string;
      theirsHash: string | null;
    }
  > = new Map();
  @state() _editNotice = '';
  /** The draft identity whose last save was refused for its run, its host or an error. */
  @state() _saveRefused: ReadonlySet<string> = new Set();
  /** The draft identity of a saved file a worker then changed; the user's version is kept. */
  @state() _fileChangedNotice = '';
  /** Bumped to replace the editor's text, such as after keeping the file's own version. */
  @state() _editorRevision = 0;
  /** Slots whose node refused a conditional write, each with the node as it was then. */
  @state() _conditionalWritesRefused: ReadonlySet<string> = new Set();
  readonly _nodesQuery = new ResourceQueryController<NodesListResult>(this, () =>
    this.requestUpdate(),
  );
  @state() _newFilePrompt = false;
  @state() _newFilePath = '';
  /** Why the file could not be created. */
  @state() _newFileError = '';
  @state() _showIgnored = true;
  @state() _pinnedFolder = '';
  // Cache the taskRelPath that auto-pin already probed so re-renders don't
  // re-issue 4 SSH FS_LIST round trips (one per candidate prefix) every time.
  _autoPinProbedFor: string | null = null;
  @state() _pinnedEntries: FileEntry[] = [];
  @state() _workerHistoryEnabled = false;
  @state() _resources: SlotResource[] = [];
  /** The stored resource list `_resources` was taken from. */
  _resourcesSource?: ResourceListResult;
  @state() _slotActions: SlotActionSummary[] = [];
  @state() _runningSlotActionIds: string[] = [];
  @state() _prNumber: number | null = null;
  @state() _prRepo: string | null = null;
  @state() _prThreads: PRReviewThread[] = [];
  @state() _prCurrentUser = '';
  @state() _prCommentsLoading = false;
  @state() _diagnostics: Diagnostic[] = [];
  @state() _diagnosticsLoading = false;
  @state() _diagnosticsTruncated = false;
  @state() _unavailableContextKeys = new Set<string>();
  /** The file the position below belongs to. */
  @state() _revealPath = '';
  @state() _revealLine = 0;
  @state() _revealColumn = 0;
  @state() _showInlineComments = false;
  @state() _linkedRun: Run | null = null;
  @state() _unpinnedWorkspaceRunId: string | null = null;
  @state() _linkedRunCurrent = false;
  @state() _linkedRunReadError = '';
  @state() _runCommandError = '';
  @state() _tmuxRestoreRunning = false;
  _tmuxRestoreRequest?: symbol;
  @state() _tmuxRestoreFeedback = '';
  @state() _tmuxRestoreError = '';
  @state() _historyOpen = false;
  @state() _historyRunId = '';
  @state() _loadRunOpen = false;
  /** In-flight operator-initiated slot.prepare (load-run / switch-branch). */
  @state() _activePrepare: PrepareProgressState | null = null;
  @state() _manualToggling = false;
  @state() _pinnedHeight = 200;
  /** Whose saved panels are shown. */
  _panelScope?: string;
  @state() _copiedSlotActionId = '';
  /** Inline error feedback for configured slot_actions failures in the slot-header strip. */
  @state() _failedSlotActionId = '';
  @state() _failedSlotActionMsg = '';
  _resizing = false;
  _resizeStartY = 0;
  _resizeStartValue = 0;

  // --- Subscriptions ---
  _unsubState?: () => void;
  _unsubDrafts?: () => void;
  _unsubConn?: () => void;
  _unsubResourceStatus?: () => void;
  _unsubPrepareTracker?: () => void;
  _unsubPanelOwner?: () => void;
  _liveInitPending = false;
  _recoveryEpoch = 0;
  _confirmTimer = new ConfirmActionTimer({
    pendingConfirm: () => this._pendingConfirm,
    setPendingConfirm: (pending) => {
      this._pendingConfirm = pending;
    },
  });
  _copyFeedback = new CopyFeedbackTimer({
    copiedKey: () => this._copiedSlotActionId,
    setCopiedKey: (key) => {
      this._copiedSlotActionId = key;
    },
  });
  readonly _recoveryNotice = new ReadNoticeDelay(() => this.requestUpdate());
  readonly _workspaceReads: WorkspaceReads = new WorkspaceReads(
    this,
    () => {
      if (this._workspaceReads?.ready) {
        this._recoveryPhase = 'live';
        this._recoveryMessage = '';
        this._wsError = '';
      } else if (
        this._workspaceReads?.settledOrUnavailable &&
        this._recoveryPhase === 'rehydrating'
      ) {
        this._recoveryPhase = 'live';
        this._recoveryMessage = '';
      }
      const branchError = this._workspaceReads?.errorFor(Methods.GIT_BRANCH_DIFF);
      if (branchError && !this._branchDiffLoading) this._branchDiffError = branchError;
    },
    () => slotViewWorkspaceReadRunId(this),
    () => {
      this._liveEntries = [];
      this._pinnedEntries = [];
      this._liveGitData = null;
      this._liveFileContents = new Map();
      this._liveFileHashes = new Map();
      this._liveDiffContents = new Map();
    },
  );
  _prevSlotId = '';
  _slotSwitcherSignature = '';
  _boundKeyHandler = this._handleGlobalKey.bind(this);

  /** Asks for the path of a new file, in `folder` when one is given. */
  _promptNewFile(folder = ''): void {
    if (this._workbench.narrow || this._workbench.tight) this._workbench.showEditor();
    this._newFilePath = folder && `${folder}/`;
    this._newFileError = '';
    this._newFilePrompt = true;
  }

  // Light DOM so Monaco and diff2html CSS from document.head works
  protected override createRenderRoot() {
    return this;
  }

  // --- Live mode detection ---
  get _isLive(): boolean {
    return this.slotId !== '' && this.fileEntries.length === 0;
  }

  get _entries(): FileEntry[] {
    return this._isLive ? this._liveEntries : this.fileEntries;
  }

  get _git(): GitData | null {
    return this._isLive ? this._liveGitData : this.gitData;
  }

  get _files(): Map<string, string> {
    return this._isLive ? this._liveFileContents : this.fileContents;
  }

  get _diffs(): Map<string, string> {
    return this._isLive ? this._liveDiffContents : this.diffContents;
  }

  get _gitStatusMap(): Map<string, string> {
    const map = new Map<string, string>();
    const git = this._git;
    if (git) {
      for (const c of git.changes) {
        // If a file appears in both staged and unstaged, unstaged status takes precedence for tree coloring
        if (!map.has(c.path)) {
          map.set(c.path, c.status);
        }
      }
    }
    return map;
  }

  get _isLocal(): boolean {
    return this._slot?.health.ssh === 'LOCAL';
  }

  get _isRecoveryBlocked(): boolean {
    return this._isLive && !this._workspaceReads.hasData && this._recoveryPhase !== 'live';
  }

  /** Core slot workspace reads (`fs.list` on `.` and `git.status`) are current and ready. */
  get _coreWorkspaceReadsReady(): boolean {
    if (!this.slotId) return false;
    const fsReady =
      this._workspaceReads.stateOf(Methods.FS_LIST, {
        slotId: this.slotId,
        path: '.',
        includeIgnored: this._showIgnored,
      })?.status === 'ready';
    const gitReady =
      this._workspaceReads.stateOf(Methods.GIT_STATUS, { slotId: this.slotId })?.status === 'ready';
    return fsReady && gitReady;
  }

  /** Live-slot mutations require current core workspace reads even when browsing is unblocked. */
  get _isMutationBlocked(): boolean {
    return this._isRecoveryBlocked || (this._isLive && !this._coreWorkspaceReadsReady);
  }

  get _runActionsBlocked(): boolean {
    return (
      this._isMutationBlocked || !this._linkedRunCurrent || gateway.connectionState !== 'connected'
    );
  }

  get _canRetryRecovery(): boolean {
    return (
      this._isLive && gateway.connectionState === 'connected' && this._recoveryPhase === 'error'
    );
  }
}
