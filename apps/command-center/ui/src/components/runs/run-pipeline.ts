import { html, LitElement, nothing, type PropertyValues, svg } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type AcceptanceCriterionRef,
  type AcceptanceEvidenceLink,
  type AcceptanceStatusLedger,
  deriveRunLifecycleView,
  failedRunCancelEffects,
  isTerminalRunStatus,
  Methods,
  type PriorFamilyProof,
  type Run,
  type RunCancelResult,
  type RunStep,
  type RunStepDisplayStatus,
  type TaskLiveSpend,
  type TaskProgressStructured,
  viewToggleField,
} from '@farmslot/protocol';
import {
  acceptancePanelPresentation,
  checklistProgressExecution,
  runActivityStepStatus,
  runActivityView,
  runChecklistProgressSummary,
  runChecklistProgressView,
} from '@farmslot/review-dispatch';

import '../progress-tracker/progress-tracker.js';
import './run-checklist-progress.js';
import './run-ci-watch-status.js';

import { gateway } from '../../gateway-client.js';
import type { ProgressReadNotice } from '../../utils/progress-read-status.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import {
  type AcceptanceEvidenceOpen,
  acceptancePanelInputs,
  acceptancePanelStyles,
  renderAcceptancePanel,
} from '../progress-tracker/acceptance-panel.js';
import type { PriorFamilyProofReplayOptions } from '../progress-tracker/acceptance-panel-helpers.js';
import {
  renderSpentSoFar,
  spentSoFarStyles,
  withSpentSummary,
} from '../progress-tracker/live-spend.js';
import { SubtaskOpenState } from '../progress-tracker/subtask-block.js';
import { renderCollapsiblePanel } from '../shared/collapsible-panel.js';
import type { FileTransferUiEntry } from '../shared/file-transfer-progress-model.js';
import {
  primaryTransferForRun,
  retainFileTransferStore,
  subscribeFileTransferStore,
} from '../shared/file-transfer-progress-store.js';

import { isRunWorking } from './run-detail-model.js';
import {
  type RunDetailPanelId,
  runDetailPanelOpen,
  toggleRunDetailPanel,
} from './run-detail-panels.js';
import {
  activeTaskProgressStepId,
  ciWatchOutputsForRun,
  computeLayout,
  currentPipelineNodeId,
  effectiveTaskProgressForRun,
  isInlineCiFixActiveFromOutputs,
  NODE_H,
  pipelineDetachedProgressVisible,
  type PipelineLayout,
  runAwaitsTaskSource,
  runHasTaskSource,
} from './run-pipeline-model.js';
import {
  renderPipelineControls,
  renderReviewRecoveryStatus,
  renderRunPipelineSummary,
} from './run-pipeline-panels.js';
import {
  renderCompletePipelineNode,
  renderFinalizePipelineNode,
  renderHumanGatePipelineNode,
  renderMonitorPipelineNode,
  renderPackageRefreshPipelineNode,
  renderPublicationReviewPipelineNode,
  renderReviewPipelineNode,
  type RunPipelineSpecialNodeRenderContext,
} from './run-pipeline-special-node-renderers.js';
import { pipelineStepTone } from './run-pipeline-status.js';
import { runPipelineStyles } from './run-pipeline-styles.js';
import {
  renderDefaultPipelineNode,
  renderPipelineArrow,
  renderPipelineDecisions,
  renderPipelineDefs,
  renderPipelineFocus,
  renderPipelineLanes,
  renderPublicationReviewLoops,
  renderReviewLoop,
} from './run-pipeline-svg-renderers.js';
import { formatElapsed } from './run-utils.js';

@customElement('run-pipeline')
export class RunPipeline extends LitElement {
  private readonly subtaskOpen = new SubtaskOpenState();
  @property({ attribute: false }) run!: Run;
  @property({ attribute: false }) taskProgress?: TaskProgressStructured;
  /** task.progress `liveSpend` for the run's live session: "Spent so far" and each step's cost.
   * With collapsible panels it shows once, at the top of the step progress panel. */
  @property({ attribute: false }) liveSpend?: TaskLiveSpend;
  @property({ attribute: false }) taskProgressNotice?: ProgressReadNotice;
  @property({ attribute: false }) evidenceModel?: EvidenceReviewModel | null;
  @property({ attribute: false }) acceptanceStatus?: AcceptanceStatusLedger | null;
  @property({ attribute: false }) acceptanceCriteria?: AcceptanceCriterionRef[] | null;
  @property({ attribute: false }) acceptanceStatusError?: string | null;
  @property({ attribute: false }) acceptanceEvidenceLinks?: AcceptanceEvidenceLink[] | null;
  @property({ attribute: false }) acceptanceEvidenceLinksError?: string | null;
  @property({ attribute: false }) priorFamilyProof?: PriorFamilyProof | null;
  @property({ attribute: false }) replayPriorRecipe?: PriorFamilyProofReplayOptions | null;
  @property({ attribute: false }) acceptanceEvidenceHref?: (evidencePath: string) => string;
  @property({ attribute: false }) acceptanceEvidenceOpen?: (open: AcceptanceEvidenceOpen) => void;
  @property() selectedStepName?: string;
  /** Set by a host that holds the collapsed criteria row while they are on their way. */
  @property({ attribute: false }) acceptanceRowHeld?: boolean;
  /** The host already lists every criterion in Compare by AC, so the panel starts closed. */
  @property({ attribute: false }) acceptanceCompared = false;
  /** Run detail's header already shows a blocked run's reason, so the status row leaves it out. */
  @property({ type: Boolean, attribute: 'reason-in-header' }) reasonInHeader = false;
  /**
   * Run detail: step progress and acceptance criteria become collapsible panels, with the
   * host's `canvas-detail` slot under the canvas and its `artifacts` slot between them.
   */
  @property({ type: Boolean, attribute: 'collapsible-panels' }) collapsiblePanels = false;
  @state() private monitorExpanded = false;
  /**
   * Command Center opens an unsettled child on first sight (this panel exists
   * to watch work in flight); after that the viewer's own expand/collapse wins,
   * so a progress update cannot reopen what they closed. Scoped by run: this
   * element is reused when run detail swaps the run, and `runChanged` resets
   * only the state it knows about.
   */
  @state() private autoExpandDone = false;
  @state() private cancelPending = false;
  @state() private transferProgress: FileTransferUiEntry | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private _unsubTransfer: (() => void) | null = null;
  private _releaseTransfer: (() => void) | null = null;

  private readonly displayChoices = new ViewStateBindings(
    this,
    [
      viewBinding(
        viewToggleField('panels', 'monitor-details', false),
        () => this.monitorExpanded,
        (value) => {
          this.monitorExpanded = value;
        },
      ),
    ],
    undefined,
    'replace',
  );

  static styles = [runPipelineStyles, acceptancePanelStyles, spentSoFarStyles];

  willUpdate(changed: PropertyValues) {
    if (changed.has('run')) {
      const previous = changed.get('run') as Run | undefined;
      const runChanged = previous?.id !== this.run?.id;
      const terminal = this.run ? isTerminalRunStatus(this.run.status) : false;
      if (runChanged || terminal) this.cancelPending = false;
      if (runChanged) this.transferProgress = primaryTransferForRun(this.run?.id);
    }
    if (
      !this.collapsiblePanels &&
      !this.autoExpandDone &&
      (changed.has('run') || changed.has('taskProgress'))
    ) {
      if (this._activeTaskProgress()) {
        this.monitorExpanded = true;
        this.autoExpandDone = true;
      }
    }
  }

  connectedCallback() {
    super.connectedCallback();
    this.elapsedTimer = setInterval(() => this.requestUpdate(), 1000);
    this._releaseTransfer = retainFileTransferStore();
    this._unsubTransfer = subscribeFileTransferStore(() => {
      this.transferProgress = primaryTransferForRun(this.run?.id);
    });
    this.transferProgress = primaryTransferForRun(this.run?.id);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    this._unsubTransfer?.();
    this._unsubTransfer = null;
    this._releaseTransfer?.();
    this._releaseTransfer = null;
  }

  private _vis(step: RunStep): RunStepDisplayStatus {
    return runActivityStepStatus(this.run, step);
  }

  render() {
    if (!this.run) return nothing;
    const layout = computeLayout(this.run);
    const activity = runActivityView(this.run);
    const activityLabel =
      this.reasonInHeader && this.run.status === 'blocked'
        ? undefined
        : activity
          ? `${activity.label}${activity.startedAt ? ` · ${formatElapsed(activity.startedAt)}` : ''}`
          : deriveRunLifecycleView(this.run).activityLabel;
    const isActive = !isTerminalRunStatus(this.run.status);
    const recovery = this.run.engineState?.publishGate?.reviewRecovery;
    const showRecovery = Boolean(recovery && recovery.status !== 'recovered');

    return html`
      <div class="pipeline-wrap">
        ${activityLabel
          ? html`<div class="pipeline-status-row">
              <span role="status" class="pipeline-activity" title=${activityLabel}
                >${activityLabel}</span
              >
              ${isActive && !showRecovery ? this.renderControls() : nothing}
            </div>`
          : nothing}
        ${showRecovery
          ? html`
              <div class="pipeline-status-row">
                ${renderReviewRecoveryStatus(this.run)}
                ${isActive ? this.renderControls() : nothing}
              </div>
            `
          : isActive && !activityLabel
            ? this.renderControls()
            : nothing}
        <svg
          viewBox="0 0 ${layout.width} ${layout.height}"
          width="${layout.width}"
          class="pipeline-svg"
          preserveAspectRatio="xMinYMin meet"
        >
          ${this.renderSvgContent(layout)}
        </svg>
        ${this.collapsiblePanels ? nothing : this.renderChecklist()}
        <run-ci-watch-status .run=${this.run}></run-ci-watch-status>
        ${this.renderRunSummary()}
        ${!this.collapsiblePanels && this.transferProgress?.state === 'running'
          ? html`
              <div
                class="pipeline-transfer-strip"
                data-testid="pipeline-transfer-strip"
                title=${this.transferProgress.path}
              >
                <span class="pipeline-transfer-label"
                  >${this.transferProgress.phase === 'mirror'
                    ? 'mirroring'
                    : this.transferProgress.phase === 'upload'
                      ? 'uploading'
                      : 'transferring'}</span
                >
                <span class="pipeline-transfer-meta"
                  >${this.transferProgress.label ?? this.transferProgress.path.split('/').pop()} ·
                  ${this.transferProgress.totalBytes > 0
                    ? `${Math.min(
                        100,
                        Math.round(
                          (this.transferProgress.bytesTransferred /
                            this.transferProgress.totalBytes) *
                            100,
                        ),
                      )}%`
                    : '…'}${this.transferProgress.filesTotal
                    ? ` · ${this.transferProgress.filesCompleted ?? 0}/${this.transferProgress.filesTotal} files`
                    : ''}</span
                >
              </div>
            `
          : nothing}
        ${this.collapsiblePanels
          ? this.renderPanels()
          : html`${this.renderProgressSection()}${this.renderAcceptanceSection()}`}
      </div>
    `;
  }

  /** The one-line checklist. Above the full list only what that list does not say is left of it. */
  private renderChecklist(listed = false) {
    const acknowledgedAt = checklistProgressExecution(this.taskProgress, this.run)?.acknowledgedAt;
    if (listed && !this.taskProgressNotice && !acknowledgedAt) return nothing;
    return html`<run-checklist-progress
      .run=${listed && this.taskProgressNotice?.kind !== 'saved' ? undefined : this.run}
      .progress=${this.taskProgress}
      .showSubtasks=${true}
      .stale=${this.taskProgressNotice?.kind === 'saved'}
      .error=${this.taskProgressNotice?.kind === 'error' ? this.taskProgressNotice.text : undefined}
      .acknowledgedAt=${acknowledgedAt}
    ></run-checklist-progress>`;
  }

  private renderProgressSection() {
    const progress = this._shownTaskProgress();
    return (this.collapsiblePanels || this.monitorExpanded) &&
      progress &&
      pipelineDetachedProgressVisible(this.run, this.selectedStepName, progress)
      ? this.renderProgressPanel(progress)
      : nothing;
  }

  /** A collapsible panel lists whatever checklist its header counts; its header alone closes it. */
  private _shownTaskProgress(): TaskProgressStructured | undefined {
    return this.collapsiblePanels ? this._effectiveTaskProgress() : this._activeTaskProgress();
  }

  private renderAcceptanceSection(panel = this.renderAcceptancePanel()) {
    return this.acceptanceRowHeld === undefined
      ? panel
      : html`<div class="acceptance-slot" ?data-held=${this.acceptanceRowHeld}>${panel}</div>`;
  }

  private acceptanceInputs() {
    // No task read is meaningful until write-task records its source. Registered criteria
    // still belong to this run and can be shown while the task is being prepared.
    return this.run && runAwaitsTaskSource(this.run)
      ? acceptancePanelInputs({ run: this.run })
      : acceptancePanelInputs(this);
  }

  /** Run detail's order: canvas detail, step progress, the host's artifacts, criteria. */
  private renderPanels() {
    const checklist =
      runChecklistProgressView(this.run, this.taskProgress) ??
      runChecklistProgressSummary(this._activeTaskProgress());
    const hasProgress = Boolean(
      checklist || checklistProgressExecution(this.taskProgress, this.run)?.acknowledgedAt,
    );
    const progressSummary = withSpentSummary(
      checklist ? `${checklist.counts} · ${checklist.label}` : '',
      this.liveSpend,
    );
    const acceptance = this.renderAcceptancePanel();
    const inputs = acceptance === nothing ? null : this.acceptanceInputs();
    const awaitingTask = Boolean(this.run && runAwaitsTaskSource(this.run));
    const criteriaCount = inputs
      ? (inputs.criteria ?? inputs.ledger.criteria).length || inputs.evidenceModel?.claims.length
      : 0;
    const progressOpen = runDetailPanelOpen('run-step-progress');
    const detachedInspector = Boolean(this.selectedStepName) && !progressOpen;
    return html`
      ${hasProgress
        ? renderCollapsiblePanel({
            id: 'run-step-progress',
            label: 'Step progress',
            summary: progressSummary,
            open: progressOpen,
            onToggle: () => this.togglePanel('run-step-progress'),
            body: () =>
              html`${renderSpentSoFar(this.liveSpend)}${this.renderChecklist(
                  Boolean(this._effectiveTaskProgress()?.totalSteps),
                )}<slot name="canvas-detail"></slot>${this.renderProgressSection()}`,
          })
        : nothing}
      ${detachedInspector || !hasProgress ? html`<slot name="canvas-detail"></slot>` : nothing}
      <slot name="artifacts"></slot>
      ${inputs || this.acceptanceRowHeld || awaitingTask
        ? renderCollapsiblePanel({
            id: 'run-acceptance',
            label: 'Acceptance criteria',
            summary:
              inputs && criteriaCount
                ? acceptancePanelPresentation(
                    inputs.ledger,
                    inputs.criteria ?? inputs.ledger.criteria,
                    inputs.evidenceModel,
                    inputs.registration,
                  ).counts
                : awaitingTask
                  ? 'Preparing task'
                  : inputs
                    ? ''
                    : 'Reading criteria',
            open: runDetailPanelOpen('run-acceptance', !this.acceptanceCompared),
            onToggle: () => this.togglePanel('run-acceptance', !this.acceptanceCompared),
            body: () => this.renderAcceptanceSection(acceptance),
          })
        : nothing}
    `;
  }

  private togglePanel(id: RunDetailPanelId, defaultOpen?: boolean): void {
    toggleRunDetailPanel(id, defaultOpen);
    this.requestUpdate();
  }

  private _selectStep(step: RunStep): void {
    this.dispatchEvent(
      new CustomEvent('step-select', { detail: { step }, bubbles: true, composed: true }),
    );
  }

  private renderSvgContent(layout: PipelineLayout) {
    const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]));
    const specialNodeContext = this._specialNodeContext();
    const stepTone = (step: RunStep, status = this._vis(step)) =>
      pipelineStepTone({ ...step, status }, { runError: this.run.error, run: this.run });
    return svg`
      ${renderPipelineDefs()}
      ${renderPipelineLanes(layout)}
      ${layout.arrows.map((a, i) => {
        const step = layout.nodes[i].step;
        const status = this._vis(step);
        return renderPipelineArrow(a, status, stepTone(step, status));
      })}
      ${layout.nodes.map(
        (n) => svg`
        <g class="pipeline-node" data-node-id=${n.id} data-status=${this._vis(n.step)}>
          <clipPath id=${`pipeline-clip-${n.id}`}>
            <rect x=${n.x} y=${n.y} width=${n.w} height=${NODE_H} rx="6"/>
          </clipPath>
          <g clip-path=${`url(#pipeline-clip-${n.id})`}>
          ${
            n.id === 'monitor'
              ? renderMonitorPipelineNode(n, specialNodeContext)
              : n.id === 'review'
                ? renderReviewPipelineNode(n, specialNodeContext)
                : n.id === 'complete'
                  ? renderCompletePipelineNode(n, specialNodeContext)
                  : n.id === 'package-refresh'
                    ? renderPackageRefreshPipelineNode(n, specialNodeContext)
                    : n.id.includes('publication-review-')
                      ? renderPublicationReviewPipelineNode(n, specialNodeContext)
                      : n.id === 'human-gate'
                        ? renderHumanGatePipelineNode(n, specialNodeContext)
                        : n.id === 'finalize'
                          ? renderFinalizePipelineNode(n, specialNodeContext)
                          : renderDefaultPipelineNode(n, {
                              run: this.run,
                              visibleStatus: this._vis(n.step),
                              onStepSelect: (step) => this._selectStep(step),
                            })
          }
          </g>
          <title>${n.step.detail ?? n.meta ?? n.step.outputs?.reason ?? n.label ?? n.id}</title>
        </g>
      `,
      )}
      ${renderReviewLoop(nodeMap, (step) => this._vis(step), stepTone)}
      ${renderPublicationReviewLoops(layout.nodes, (step) => this._vis(step))}
      ${renderPipelineDecisions(this.run, nodeMap)}
      ${renderPipelineFocus({
        nodes: layout.nodes,
        selectedStepName: this.selectedStepName,
        currentNodeId: currentPipelineNodeId(this.run),
      })}
    `;
  }

  private _specialNodeContext(): RunPipelineSpecialNodeRenderContext {
    return {
      run: this.run,
      visibleStatus: (step) => this._vis(step),
      inlineCiFixActive:
        this._isInlineCIFixActive() && currentPipelineNodeId(this.run) === 'monitor',
      monitorTaskProgress: this._monitorTaskProgress(),
      reviewTaskProgress: this._reviewTaskProgress(),
      transferProgress: this.transferProgress,
      toggleProgressPanel: () => {
        if (this.collapsiblePanels) {
          // A collapsed step-progress panel opens to show what was asked for.
          if (!runDetailPanelOpen('run-step-progress')) this.togglePanel('run-step-progress');
          return;
        }
        this.monitorExpanded = !this.monitorExpanded;
      },
      onStepSelect: (step) => this._selectStep(step),
    };
  }

  private renderControls() {
    return renderPipelineControls(
      this.run,
      {
        pause: () => this.handlePause(),
        resume: () => this.handleResume(),
        cancel: () => this.handleCancel(),
      },
      { cancelPending: this.cancelPending },
    );
  }

  private renderRunSummary() {
    return renderRunPipelineSummary(this.run);
  }

  /**
   * The acceptance ledger sits beside the progress panel, not under a step: it is
   * the run's proof record for the whole task directory. Always visible when the
   * run has one, because whether the criteria are proven is the question the
   * operator opens run detail to answer.
   */
  private renderAcceptancePanel() {
    if (this.run && runAwaitsTaskSource(this.run) && !this.acceptanceInputs())
      return html`<p role="status" data-testid="acceptance-awaiting-task">
        Criteria will appear when the task is written.
      </p>`;
    if (!runHasTaskSource(this.run) && !(this.run && runAwaitsTaskSource(this.run))) return nothing;
    const inputs = this.acceptanceInputs();
    if (!inputs) return nothing;
    const { ledger, ...options } = inputs;
    return renderAcceptancePanel(ledger, {
      ...options,
      embedded: this.collapsiblePanels,
      showOccurrences: true,
      openOccurrence: (traceIndex) =>
        this.dispatchEvent(
          new CustomEvent('recipe-proof', {
            detail: { traceIndex },
            bubbles: true,
            composed: true,
          }),
        ),
      ...(this.acceptanceEvidenceHref ? { evidenceHref: this.acceptanceEvidenceHref } : {}),
      ...(this.acceptanceEvidenceOpen ? { openEvidence: this.acceptanceEvidenceOpen } : {}),
      ...(this.replayPriorRecipe ? { replayPriorRecipe: this.replayPriorRecipe } : {}),
    });
  }

  private renderProgressPanel(progress: TaskProgressStructured) {
    return html`<progress-tracker
      .structured=${progress}
      .openScope=${this.subtaskOpen.scope(this.run?.id)}
      .activeStep=${this._activeTaskProgressStepId()}
      .activeTaskBasename=${this.run.activeTaskFile?.split('/').pop()}
      .runId=${this.run.id}
      .run=${this.run}
      .runActive=${isRunWorking(this.run)}
      .liveSpend=${this.collapsiblePanels ? undefined : this.liveSpend}
      ?closable=${!this.collapsiblePanels}
      @progress-close=${() => {
        this.monitorExpanded = false;
      }}
    ></progress-tracker>`;
  }

  private _isInlineCIFixActive(): boolean {
    return isInlineCiFixActiveFromOutputs(ciWatchOutputsForRun(this.run));
  }

  private _effectiveTaskProgress(): TaskProgressStructured | undefined {
    return effectiveTaskProgressForRun(this.run, this.taskProgress);
  }

  private _monitorTaskProgress(): TaskProgressStructured | undefined {
    return this._activeTaskProgressStepId() === 'monitor'
      ? this._effectiveTaskProgress()
      : undefined;
  }

  private _reviewTaskProgress(): TaskProgressStructured | undefined {
    return this._activeTaskProgressStepId() === 'review'
      ? this._effectiveTaskProgress()
      : undefined;
  }

  private _activeTaskProgress(): TaskProgressStructured | undefined {
    const activeStep = this._activeTaskProgressStepId();
    return activeStep ? this._effectiveTaskProgress() : undefined;
  }

  private _activeTaskProgressStepId(): 'monitor' | 'review' | 'ci-watch' | 'human-gate' | null {
    return activeTaskProgressStepId(this.run, this.taskProgress);
  }

  private async handlePause() {
    try {
      await gateway.request(Methods.RUN_PAUSE, { runId: this.run.id });
    } catch (err) {
      console.error('Failed to pause run:', err);
      alert(`Pause failed: ${(err as Error).message}`);
    }
  }

  private async handleResume() {
    try {
      await gateway.request(Methods.RUN_RESUME, { runId: this.run.id });
    } catch (err) {
      console.error('Failed to resume run:', err);
      alert(`Resume failed: ${(err as Error).message}`);
    }
  }

  private async handleCancel() {
    if (this.cancelPending) return;
    this.cancelPending = true;
    try {
      const result = await gateway.request<RunCancelResult>(Methods.RUN_CANCEL, {
        runId: this.run.id,
      });
      // The run reaching `cancelled` does not mean teardown finished. Silence here
      // would tell the operator the stop fully landed while a slot stays claimed.
      const failed = failedRunCancelEffects(result.effects);
      if (failed.length) {
        alert(
          `Run cancelled, but part of the teardown failed:\n${failed
            .map((effect) => `${effect.name}: ${effect.detail ?? 'failed'}`)
            .join('\n')}`,
        );
      }
    } catch (err) {
      this.cancelPending = false;
      console.error('Failed to cancel run:', err);
      alert(`Cancel failed: ${(err as Error).message}`);
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'run-pipeline': RunPipeline;
  }
}
