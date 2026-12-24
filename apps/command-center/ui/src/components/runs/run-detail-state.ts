import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import type {
  AcceptanceCriterionRef,
  AcceptanceEvidenceLink,
  AcceptanceStatusLedger,
  PriorFamilyProof,
  PRStatus,
  RecipeRunArtifactGroup,
  Run,
  RunListRow,
  RunStep,
  TaskLiveSpend,
  TaskProgressStructured,
} from '@farmslot/protocol';

import type { LightboxItem } from '../shared/media-lightbox-types.js';

import type { PriorRecipeReplayState } from './run-detail/prior-recipe-replay-controller.js';
import { RUN_OUTPUT_SCOPE } from './run-detail-model.js';
import type { RunPostureGateState } from './run-detail-posture-gate-renderers.js';
import type { RunPostureStatusState } from './run-detail-posture-renderers.js';
import type { RunSessionRowState } from './run-detail-session-renderers.js';

export abstract class RunDetailState extends LitElement {
  @property() runId = '';
  @property({ type: Boolean }) embedded = false;
  @property({ type: Boolean, attribute: 'mock-data' }) mockData = false;
  @property({ attribute: false }) mockRun: Run | null = null;
  @property({ attribute: false }) mockArtifactTextLoader:
    | ((path: string) => Promise<string>)
    | null = null;
  @state() run: Run | null = null;
  /** The run's list row, shown as the header until run.get answers. */
  @state() standInRow: RunListRow | null = null;
  @state() prStatus: PRStatus | null = null;
  @state() siblings: RunListRow[] = [];
  @state() taskProgress: TaskProgressStructured | null = null;
  /** The viewed session's spend so far, from the same progress read. */
  @state() liveSpend: TaskLiveSpend | null = null;
  /** The run's acceptance ledger (ADR-060), from the same progress read. */
  @state() acceptanceStatus: AcceptanceStatusLedger | null = null;
  /** Registered criteria, from the same read: a criterion with no verdict still shows. */
  @state() acceptanceCriteria: AcceptanceCriterionRef[] | null = null;
  /** Why the ledger could not be read; the panel says so rather than showing nothing. */
  @state() acceptanceStatusError: string | null = null;
  /** Manifest-linked criteria, sent only when the run has no ledger. */
  @state() acceptanceEvidenceLinks: AcceptanceEvidenceLink[] | null = null;
  /** Why the evidence manifest behind that fallback could not be read. */
  @state() acceptanceEvidenceLinksError: string | null = null;
  /** Read-only family proof hint when strict publish-gate inheritance does not qualify. */
  @state() priorFamilyProof: PriorFamilyProof | null = null;
  @state() _priorRecipeReplay: PriorRecipeReplayState | null = null;
  _priorRecipeReplayUnsub?: () => void;
  @state() liveTimeoutPrStatus: PRStatus | null = null;
  @state() liveTimeoutPrStatusRefreshing = false;
  @state() liveTimeoutPrStatusFailed = false;
  @state() _ciPoking = false;
  @state() _ciPokeStatus: { ok: boolean; msg: string } | null = null;
  @state() _now = Date.now();
  @state() selectedStep: RunStep | null = null;
  @state() selectedStepProgress: TaskProgressStructured | null = null;
  @state() _pendingConfirm: string | null = null;
  @state() _decisionResolveError: { runId: string; decisionId: string; message: string } | null =
    null;
  @state() _triageDecisionLink: { runId: string; decisionId: string; assessmentId: string } | null =
    null;
  /** Per-agent-context state for the runner-session copy buttons, keyed by context id. */
  @state() _sessionStates: Record<string, RunSessionRowState | undefined> = {};
  /**
   * Guards late `run.sessionCommand` responses against a newer click or run,
   * per agent context so one row's click cannot strand another row's request.
   */
  _sessionRequestSeq: Record<string, number> = {};
  /** ADR-054 posture summary, re-read from `runtime.posture.status` on every run update. */
  @state() _postureStatus: RunPostureStatusState = { status: 'idle' };
  /** Operator gate choice plus the Gateway's preview for it. */
  @state() _postureGate: RunPostureGateState = { choice: null, status: 'idle' };
  _postureStatusRequestSeq = 0;
  _postureStatusKey = '';
  /**
   * Which pending decisions the current gate preview belongs to. A decision
   * resolved elsewhere followed by a new one keeps the same run id, so the
   * run-switch reset alone would leave a stale plan on screen.
   */
  _postureGateKey = '';
  _posturePreviewRequestSeq = 0;
  @state() _rescueInProgress = false;
  @state() _publicationActions: Record<string, { busy: boolean; error?: string }> = {};
  @state() _interactiveDevActionInProgress: string | null = null;
  @state() _handoffSignalCheckBusy = false;
  @state() _handoffSignalCheckError: string | null = null;
  @state() _selectedSlotId: string | null = null;
  @state() _resetBranch = false;
  @state() _branchNudgeShowPicker = false;
  @state() _showTerminal = false;
  @state() _showNativeHistory = false;
  @state() _terminalContextId = '';
  @state() _terminalRole = '';
  @state() _hydrating = false;
  @state() _bootstrapFailed = false;
  @state() _connectionStale = false;
  @state() _directRunRefreshing = false;
  @state() _directRunRefreshFailed = false;
  @state() _directRunUnavailable = false;
  @state() _evidenceLightboxOpen = false;
  @state() _evidenceLightboxItems: LightboxItem[] = [];
  /** What the open lightbox steps through: the run's output, or one criterion's evidence. */
  @state() _evidenceLightboxScope = RUN_OUTPUT_SCOPE;
  /** Acceptance data has no cached value or error while its shared query loads. */
  @state() _taskProgressLoading = false;
  /** The criterion whose evidence the open lightbox steps through, if any. */
  _evidenceLightboxCriterionId: string | null = null;
  /** The criterion's files were asked for as a gallery instead of the recording review. */
  @state() _evidenceGallery = false;
  @state() _evidenceLightboxIndex = 0;
  /** An artifact link that could not be opened, and why. Never a silent no-op. */
  @state() _evidenceArtifactUnavailable: { path: string; reason: string } | null = null;
  @state() _recipeRuns: RecipeRunArtifactGroup[] = [];
  @state() _selectedRecipeRunId = '';
  _confirmTimer?: ReturnType<typeof setTimeout>;
  _jumpTimer?: ReturnType<typeof setTimeout>;
  /** The replay whose attempt to select once the run lists it. */
  _pendingRecipeReplay = '';
  unsub?: () => void;
  _clock?: ReturnType<typeof setInterval>;
  _suppressHashSync = false;
  _lastRequestedRunId = '';
  _liveTimeoutRequestSeq = 0;
  _lastLiveTimeoutFetchAt = 0;
  _liveTimeoutKey = '';
  _autoResolvedTimeoutDecisionIds = new Set<string>();
}
