import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type {
  Run,
  RunGetResult,
  RunListResult,
  RunRecipeRunsForRunResult,
  SlotStatus,
  TaskProgressResult,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';
import type { VisualJudgmentFeedback } from '@farmslot/review-dispatch';

import type { AcceptanceEvidenceOpen } from '../../progress-tracker/acceptance-panel.js';
import type { ArtifactBrowserView } from '../../shared/artifact-browser-model.js';
import type { EvidenceReviewerSelection } from '../../shared/evidence-reviewer.js';
import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type { CIWatchPokeController } from '../ci-watch-actions.js';
import type { LiveArtifactRefresh } from '../run-artifact-live-refresh.js';
import type { RunDetailState } from '../run-detail-state.js';

export type ReviewLinkState = Pick<
  EvidenceReviewerSelection,
  'atMs' | 'check' | 'link' | 'timelinePage' | 'recordingPath' | 'recordingRevision'
>;

export interface ArtifactBrowserCache {
  key: string;
  view: ArtifactBrowserView;
}

export interface DefaultDiffPathCache {
  run: Run;
  output: Run['output'];
  path: string | null;
}

export interface OpenEvidenceLightboxOptions {
  /** False when the URL already names this file. */
  writeHash?: boolean;
  /** A criterion's file gallery, which stays in run detail rather than the gate's review. */
  gallery?: boolean;
}

export interface RunDetailHost extends RunDetailState {
  _runObservation: ResourceQueryState<RunGetResult>;
  _recipeObservation: ResourceQueryState<RunRecipeRunsForRunResult>;
  _progressObservation: ResourceQueryState<TaskProgressResult>;
  _selectedProgressObservation: ResourceQueryState<TaskProgressResult>;
  _snapshotObservation: ResourceQueryState<RunGetResult>;

  _viewWorkspaceKey?: string;
  _viewVersion: number;
  _viewConnectionId?: string | number;
  _recipeRequestedId: string;
  _restoredRecipeCall: string;
  _linkRecipeOverride: string;
  _evidenceLightboxPinKey: string;

  readonly detailQuery: ResourceQueryController<RunGetResult>;
  readonly snapshotQuery: ResourceQueryController<RunGetResult>;
  readonly recipeQuery: ResourceQueryController<RunRecipeRunsForRunResult>;
  readonly siblingQuery: ResourceQueryController<RunListResult>;
  readonly progressQuery: ResourceQueryController<TaskProgressResult>;
  readonly selectedProgressQuery: ResourceQueryController<TaskProgressResult>;

  evidenceModel: EvidenceReviewModel | null;
  _recordedEvidence: RunRecipeRunsForRunResult['recordedEvidence'];
  _visualReviewReasons: Record<string, string>;
  _visualReviewBusy: boolean;
  _visualReviewFeedback?: VisualJudgmentFeedback;
  _visualReviewMessage: string;
  _visualReviewScope: string;
  _evidenceGroupId: string | null;
  /** The attempt the shown package belongs to; set even while its media paths are task-relative. */
  _evidenceServedGroupId: string | null;
  _evidenceTaskRelative: boolean;
  _sharedPanelFocusKey: string;
  _artifactBrowserFocusedRun: string;
  _acceptanceRowRunId: string | null;

  readonly _ciPoke: CIWatchPokeController;
  _artifactSyncError: string | null;
  readonly _liveArtifacts: LiveArtifactRefresh;
  _artifactBrowserCache?: ArtifactBrowserCache;
  _defaultDiffPathCache?: DefaultDiffPathCache;
  _unsubTransfers?: () => void;
  _fleetSlots: readonly SlotStatus[];
  _rereviewInFlight: boolean;
  _presentedProgressData?: TaskProgressResult;
  _reviewLink?: ReviewLinkState;
  _reviewLinkKey: string;
  _refreshingOutput: boolean;
  _outputError: string;
  _closingOutput: boolean;

  _onHashChange: () => void;
  readonly _acceptanceEvidenceHref: (evidencePath: string) => string;
  readonly _openAcceptanceEvidence: (open: AcceptanceEvidenceOpen) => void;
  readonly _openRecipeProof: (traceIndex: number) => void;
  readonly _composedEvidenceUrl: (path: string) => string;

  _bindRecipeRuns(run: Run): void;
  _acceptRecipeObservation(state: ResourceQueryState<RunRecipeRunsForRunResult>): void;
  _acceptProgressObservation(): void;
  _captureView(runId?: string): () => boolean;
  _assertRunReady(runId: string): Run;
  _actionsBlocked(): boolean;
  _runBootstrapBlocked(): boolean;
}
