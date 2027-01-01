import { customElement, state } from 'lit/decorators.js';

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

import './run-detail/register-elements.js';

import { resourcePresentationChanged } from '../../utils/resource-presentation.js';
import type { AcceptanceEvidenceOpen } from '../progress-tracker/acceptance-panel.js';
import { evalRunBadgeStyles } from '../shared/eval-run-badge.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { refreshRunMirror } from '../shared/run-mirror-refresh.js';
import { skillOnlyBadgeStyles } from '../shared/skill-only-badge.js';

import { handleRunDetailHashChange } from './run-detail/artifact-browser-controller.js';
import {
  captureEvidenceResolver,
  openAcceptanceEvidence,
} from './run-detail/evidence-lightbox-controller.js';
import { openRecipeProof } from './run-detail/evidence-review-controller.js';
import {
  actionsBlocked,
  assertRunReady,
  captureView,
  connectRunDetail,
  disconnectRunDetail,
  handleRunDetailUpdated,
  handleRunDetailWillUpdate,
  runBootstrapBlocked,
} from './run-detail/lifecycle-controller.js';
import { acceptRecipeObservation, bindRecipeRuns } from './run-detail/recipe-controller.js';
import { acceptProgressObservation, applySiblings } from './run-detail/sync-controller.js';
import type {
  ArtifactBrowserCache,
  DefaultDiffPathCache,
  ReviewLinkState,
  RunDetailHost,
} from './run-detail/types.js';
import { renderRunDetailHost } from './run-detail/view-renderers.js';
import { CIWatchPokeController } from './ci-watch-actions.js';
import { LiveArtifactRefresh } from './run-artifact-live-refresh.js';
import { RunDetailState } from './run-detail-state.js';
import { runDetailStyles } from './run-detail-styles.js';
import { runVisualProofStyles } from './run-visual-proof-styles.js';

@customElement('run-detail')
export class RunDetail extends RunDetailState implements RunDetailHost {
  static styles = [runDetailStyles, runVisualProofStyles, evalRunBadgeStyles, skillOnlyBadgeStyles];

  @state({ hasChanged: resourcePresentationChanged })
  _runObservation: ResourceQueryState<RunGetResult> = { status: 'loading' };
  @state({ hasChanged: resourcePresentationChanged })
  _recipeObservation: ResourceQueryState<RunRecipeRunsForRunResult> = { status: 'loading' };
  @state({ hasChanged: resourcePresentationChanged })
  _progressObservation: ResourceQueryState<TaskProgressResult> = { status: 'loading' };
  @state({ hasChanged: resourcePresentationChanged })
  _selectedProgressObservation: ResourceQueryState<TaskProgressResult> = { status: 'loading' };
  @state({ hasChanged: resourcePresentationChanged })
  _snapshotObservation: ResourceQueryState<RunGetResult> = { status: 'loading' };

  _viewWorkspaceKey?: string;
  _viewVersion = 0;
  _viewConnectionId?: string | number;
  _recipeRequestedId = '';
  _restoredRecipeCall = '';
  _linkRecipeOverride = '';
  _evidenceLightboxPinKey = '';

  readonly detailQuery = new ResourceQueryController<RunGetResult>(this, (state) => {
    this._runObservation = state;
  });
  readonly snapshotQuery = new ResourceQueryController<RunGetResult>(this, (state) => {
    this._snapshotObservation = state;
  });
  readonly recipeQuery = new ResourceQueryController<RunRecipeRunsForRunResult>(this, (state) => {
    this._recipeObservation = state;
  });
  readonly siblingQuery = new ResourceQueryController<RunListResult>(this, (state) => {
    applySiblings(this, state.data?.runs ?? []);
  });
  readonly progressQuery = new ResourceQueryController<TaskProgressResult>(this, (state) => {
    this._progressObservation = state;
  });
  readonly selectedProgressQuery = new ResourceQueryController<TaskProgressResult>(
    this,
    (state) => {
      this._selectedProgressObservation = state;
    },
  );

  @state() evidenceModel: EvidenceReviewModel | null = null;
  @state() _recordedEvidence: RunRecipeRunsForRunResult['recordedEvidence'] = undefined;
  @state() _visualReviewReasons: Record<string, string> = {};
  @state() _visualReviewBusy = false;
  @state() _visualReviewFeedback?: VisualJudgmentFeedback;
  @state() _visualReviewMessage = '';
  _visualReviewScope = '';
  _evidenceGroupId: string | null = null;
  _evidenceServedGroupId: string | null = null;
  _evidenceTaskRelative = true;
  _sharedPanelFocusKey = '';
  _artifactBrowserFocusedRun = '';
  _acceptanceRowRunId: string | null = null;

  readonly _ciPoke = new CIWatchPokeController((state) => {
    this._ciPoking = state.poking;
    this._ciPokeStatus = state.status;
  });

  /** Why the open artifact explorer's last background sync failed, if it did. */
  @state() _artifactSyncError: string | null = null;
  readonly _liveArtifacts = new LiveArtifactRefresh({
    refresh: refreshRunMirror,
    onError: (error) => {
      this._artifactSyncError = error;
    },
  });

  _artifactBrowserCache?: ArtifactBrowserCache;
  _defaultDiffPathCache?: DefaultDiffPathCache;
  _unsubTransfers?: () => void;

  /** Fleet slots, so a released or reclaimed slot re-renders the run's slot choices. */
  @state() _fleetSlots: readonly SlotStatus[] = [];
  @state() _rereviewInFlight = false;
  _presentedProgressData?: TaskProgressResult;

  /** The link the review last applied: where it left the recording and the open step check. */
  _reviewLink?: ReviewLinkState;
  /** The view the hash holds as applied or reported, so only a new link reapplies. */
  _reviewLinkKey = '';

  @state() _refreshingOutput = false;
  @state() _outputError = '';
  @state() _closingOutput = false;

  _onHashChange = () => {
    handleRunDetailHashChange(this);
  };
  readonly _acceptanceEvidenceHref = (evidencePath: string): string =>
    captureEvidenceResolver(this)(evidencePath);
  readonly _openAcceptanceEvidence = (open: AcceptanceEvidenceOpen): void => {
    openAcceptanceEvidence(this, open);
  };
  readonly _openRecipeProof = (traceIndex: number): void => {
    openRecipeProof(this, traceIndex);
  };
  readonly _composedEvidenceUrl = (path: string): string => captureEvidenceResolver(this)(path);

  override connectedCallback() {
    super.connectedCallback();
    connectRunDetail(this);
  }

  override disconnectedCallback() {
    this._viewVersion++;
    super.disconnectedCallback();
    disconnectRunDetail(this);
  }

  protected override willUpdate(changed: Map<string, unknown>): void {
    handleRunDetailWillUpdate(this, changed);
  }

  protected override updated(changed: Map<string, unknown>): void {
    handleRunDetailUpdated(this, changed);
  }

  _bindRecipeRuns(run: Run): void {
    bindRecipeRuns(this, run);
  }

  _acceptRecipeObservation(state: ResourceQueryState<RunRecipeRunsForRunResult>): void {
    acceptRecipeObservation(this, state);
  }

  _acceptProgressObservation(): void {
    acceptProgressObservation(this);
  }

  _captureView(runId = this.runId): () => boolean {
    return captureView(this, runId);
  }

  _assertRunReady(runId: string): Run {
    return assertRunReady(this, runId);
  }

  _actionsBlocked(): boolean {
    return actionsBlocked(this);
  }

  _runBootstrapBlocked(): boolean {
    return runBootstrapBlocked(this);
  }

  override render() {
    return renderRunDetailHost(this);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'run-detail': RunDetail;
  }
}
