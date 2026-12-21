import { html, LitElement, nothing } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import type {
  RunListRow,
  SlotManualReservation,
  SlotStatus,
  TaskProgressSummary,
} from '@farmslot/protocol';
import {
  cancelledRunSlotHold,
  isTerminalRunStatus,
  runDisplayTitle,
  shortFamilyId,
} from '@farmslot/protocol';
import {
  fleetBehindDefaultIfBehind,
  fleetSlotBranch,
  fleetSlotParkedWork,
} from '@farmslot/review-dispatch';

import '../shared/cancelled-run-slot-release.js';
import '../shared/status-badge.js';
import './slot-headroom-dot.js';

import { gateway } from '../../gateway-client.js';
import { getProjectSlotTrackingConfigs } from '../../state.js';
import { colors, lifecycleColor } from '../../styles/theme-tokens.js';
import { runFamilyHash } from '../../utils/run-inventory-hash.js';
import { navigateHash } from '../../utils/url-state.js';
import { dispatchLazySlotCopilotHandoff, isSlotUnhealthy } from '../chat/copilot-handoff-health.js';
import { runStatusColor } from '../runs/run-display-primitives.js';
import { renderRunTitle } from '../shared/run-title.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';
import type { SlotPendingWork } from '../work-graph/work-graph-execution-overlay.js';

import { slotBranchDisplay } from './slot-branch-display.js';
import { slotCardStyles } from './slot-card-styles.js';
import {
  nativeSessionHrefForReservation,
  renderSlotManualBadge,
  renderSlotQuickActions,
  slotManualSessionStyles,
} from './slot-manual-session-ui.js';
import { renderSlotDisabledReason, slotDisabledReasonStyles } from './slot-status-labels.js';

@customElement('slot-card')
export class SlotCard extends LitElement {
  @property({ attribute: false }) slotData!: SlotStatus;
  @property({ type: Boolean }) nodeOnline = false;
  @property({ attribute: false }) progress?: TaskProgressSummary;
  @property({ attribute: false }) linkedRun?: RunListRow;
  @property({ attribute: false }) thumbnailData?: { data: string; ts: number };
  @property({ type: Boolean }) expanded = false;
  @property({ type: Number }) pendingDecisions = 0;
  @property({ attribute: false }) pendingWork?: SlotPendingWork;

  static styles = [slotCardStyles, slotManualSessionStyles, slotDisabledReasonStyles];

  render() {
    const s = this.slotData;
    if (!s) return html``;

    const cancelledHold = cancelledRunSlotHold(s);
    const lc = s.manualReservation ? '#818cf8' : lifecycleColor(s.lifecycle);
    const isWorking = s.lifecycle === 'busy' && s.phase === 'working';
    const hasActiveRun = !!this.linkedRun && s.lifecycle === 'busy';
    const legacyIdentity = !!s.currentRunId && !s.currentFamilyId;
    const branch = slotBranchDisplay(
      { ...s, branch: fleetSlotBranch(s) },
      getProjectSlotTrackingConfigs(),
    );
    const behind = fleetBehindDefaultIfBehind(s);
    const branchClass =
      branch.tone === 'baseline'
        ? 'branch main'
        : branch.tone === 'tracking'
          ? 'branch tracking'
          : 'branch stale';

    return html`
      <div
        class="card ${isWorking ? 'working' : ''} ${hasActiveRun ? 'expandable' : ''} ${this
          .expanded
          ? 'is-expanded'
          : ''} ${!this.nodeOnline ? 'node-offline' : ''}"
        style="border-left-color: ${lc};"
        @click=${() => this._handleCardClick(s, hasActiveRun)}
      >
        <div class="slot-id">
          <span
            class="presence-dot"
            title="${this.nodeOnline
              ? 'node online'
              : 'node not connected — degraded (slot still runs)'}"
            style="background: ${this.nodeOnline
              ? colors.statusOk
              : colors.statusUnknown}; display:inline-block; vertical-align:middle; margin-right:4px;"
          ></span
          >${s.slot}
        </div>
        ${this._renderCardHeader(s, lc, isWorking, hasActiveRun)}
        <div class="card-body">
          ${this._renderThumbnail(s)}
          <div class="card-content">
            <div class="meta">
              ${cancelledHold
                ? html`<cancelled-run-slot-release
                    .hold=${cancelledHold}
                  ></cancelled-run-slot-release>`
                : nothing}
              ${branch.label ? html`<div class="${branchClass}">${branch.label}</div>` : nothing}
              <div class="behind" title=${behind ?? ''}>${behind ?? ''}</div>
              <div class="behind parked-work" title=${s.parkedWork?.latestRef ?? ''}>
                ${fleetSlotParkedWork(s) ?? ''}
              </div>
              ${s.taskId ? html`<div class="task">${this._formatTaskId(s.taskId)}</div>` : nothing}
              ${this._renderRunnerMeta(s)}
            </div>
            ${this._renderQuickActions(s)} ${this.renderPendingWork()}
            ${this._renderAlertBadges(s, legacyIdentity)}
            ${s.prHealth ? this.renderPrHealth(s.prHealth) : nothing}
            ${this.progress && (isWorking || hasActiveRun)
              ? this.renderMiniProgress(this.progress)
              : nothing}
            ${hasActiveRun ? this.renderRunBadge(this.linkedRun!) : nothing}
          </div>
        </div>
      </div>
    `;
  }

  private _handleCardClick(s: SlotStatus, hasExpandableRun: boolean) {
    this.dispatchEvent(
      new CustomEvent(hasExpandableRun ? 'slot-expand' : 'slot-selected', {
        detail: { slotId: s.slot },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _renderCardHeader(
    s: SlotStatus,
    lc: string,
    isWorking: boolean,
    hasExpandableRun: boolean,
  ) {
    return html`
      <div class="header">
        ${s.manualReservation
          ? renderSlotManualBadge(s)
          : html`<span
              class="lifecycle"
              style="background: ${lc}${isWorking ? '30' : '18'}; color: ${lc}; ${isWorking
                ? `border: 1px solid ${lc}55;`
                : ''}"
              >${s.phase ? `${s.lifecycle} (${s.phase})` : s.lifecycle}</span
            >`}
        ${renderSlotDisabledReason(s, this.nodeOnline)}
        ${isWorking ? html`<span class="working-dot" title="Agent actively working"></span>` : ''}
        <button
          class="terminal-btn"
          title="Open terminal"
          @click=${(e: Event) => {
            e.stopPropagation();
            this.dispatchEvent(
              new CustomEvent('slot-terminal', {
                detail: { slotId: s.slot },
                bubbles: true,
                composed: true,
              }),
            );
          }}
        >
          &gt;_
        </button>
        <button
          class="actions-btn"
          title="Slot actions (refresh, recycle, release...)"
          @click=${(e: Event) => {
            e.stopPropagation();
            this.dispatchEvent(
              new CustomEvent('slot-actions-open', {
                detail: { slotId: s.slot },
                bubbles: true,
                composed: true,
              }),
            );
          }}
        >
          &#x22EF;
        </button>
        ${s.hostLoad
          ? html`<slot-headroom-dot .headroom=${s.hostLoad.headroom}></slot-headroom-dot>`
          : ''}
        ${hasExpandableRun
          ? html`<span class="expand-chevron ${this.expanded ? 'open' : ''}">&#x25B8;</span>`
          : ''}
      </div>
    `;
  }

  private _renderThumbnail(s: SlotStatus) {
    if (!this.thumbnailData) return nothing;
    return html`
      <div
        class="thumbnail loaded"
        @click=${(e: Event) => {
          e.stopPropagation();
          navigateHash(`slot/${s.slot}`);
        }}
      >
        <img src="data:image/png;base64,${this.thumbnailData.data}" alt="Device preview" />
      </div>
    `;
  }

  private _renderRunnerMeta(s: SlotStatus) {
    return html`
      ${s.currentLane
        ? html`<div class="runner">
            lane:${s.currentLane}${s.currentVariant ? ` · ${s.currentVariant}` : ''}
          </div>`
        : nothing}
      ${s.currentFamilyId
        ? html`<div class="runner">family:${shortFamilyId(s.currentFamilyId)}</div>`
        : nothing}
      ${s.runner
        ? html`<div class="runner">
            ${renderRunnerModelBadge({ runner: s.runner, model: s.model })}
            <span class="agent-indicator ${s.agent === 'working' ? 'working' : ''}"
              >${s.agent === 'working' ? '*' : '-'}</span
            >
          </div>`
        : nothing}
    `;
  }

  private _renderQuickActions(s: SlotStatus) {
    return renderSlotQuickActions({
      slot: s,
      linkedRun: this.linkedRun,
      onNewSession: (slot) => this._emitManualEvent('slot-new-session', { slot }),
      onOpenSession: (_slot, reservation) => {
        navigateHash(nativeSessionHrefForReservation(reservation));
      },
      onReleaseManual: (slot, reservation) =>
        this._emitManualEvent('slot-release-manual', { slot, reservation }),
      onOpenRun: (run) => {
        navigateHash(
          isTerminalRunStatus(run.status)
            ? `family/${run.familyId}?run=${encodeURIComponent(run.id)}`
            : `run/${run.id}`,
        );
      },
    });
  }

  private _emitManualEvent(
    name: string,
    detail: { slot: SlotStatus; reservation?: SlotManualReservation },
  ) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private _renderAlertBadges(s: SlotStatus, legacyIdentity: boolean) {
    return html`
      ${this.pendingDecisions > 0
        ? html`
            <div
              class="decision-badge"
              title="${this.pendingDecisions} pending decision${this.pendingDecisions > 1
                ? 's'
                : ''} — click to review"
              @click=${(e: Event) => {
                e.stopPropagation();
                navigateHash('decisions');
              }}
            >
              ! ${this.pendingDecisions} decision${this.pendingDecisions > 1 ? 's' : ''}
            </div>
          `
        : nothing}
      ${legacyIdentity
        ? html`
            <div
              class="decision-badge"
              title="Legacy slot identity: current run exists but family/lane/variant were not persisted yet."
            >
              legacy identity
            </div>
          `
        : nothing}
      ${gateway.workspaceAccess === 'farm' && isSlotUnhealthy(s)
        ? html`
            <button
              type="button"
              class="slot-ask-copilot-btn"
              data-testid="fleet-ask-copilot"
              data-slot-id=${s.slot}
              @click=${(e: Event) => {
                e.stopPropagation();
                this._askCopilot(s);
              }}
            >
              Ask Co-Pilot
            </button>
          `
        : nothing}
    `;
  }

  private _askCopilot(slot: SlotStatus) {
    if (gateway.workspaceAccess !== 'farm') return;
    void dispatchLazySlotCopilotHandoff(this, slot);
  }

  private _formatTaskId(taskId: string): string {
    const prMatch = taskId.match(/[A-Z]+-(\d{4,6})(?:-\d{4}-\d{4})?$/);
    if (prMatch) return `PR #${prMatch[1]}`;
    if (/^[A-Z]+-\d+$/.test(taskId)) return taskId;
    return taskId.length > 20 ? '...' + taskId.slice(-16) : taskId;
  }

  private renderPendingWork() {
    const pending = this.pendingWork;
    if (!pending) return '';
    const queued = pending.queued.length;
    const running = pending.running.length;
    const ready = pending.schedulerReady.length;
    if (queued + running + ready === 0) return '';
    const label = [
      queued ? `${queued} queued` : '',
      running ? `${running} running` : '',
      ready ? `${ready} scheduler-ready, not queued` : '',
    ]
      .filter(Boolean)
      .join(' / ');
    const firstItems = [...pending.running, ...pending.queued, ...pending.schedulerReady].slice(
      0,
      3,
    );
    return html`
      <div class="pending-work-badge" title="Graph/backlog work visible for this slot">
        ${label}
      </div>
      <div class="pending-work-list">
        ${firstItems.map((item) => html`<div>${item.kind}: ${item.title}</div>`)}
      </div>
    `;
  }

  private renderRunBadge(run: RunListRow) {
    const sc = runStatusColor(run.status);
    const currentStep = run.steps.find((s) => s.status === 'running');
    return html`
      <div
        class="run-badge"
        title=${runDisplayTitle({ summary: run.summary, ticketOrPr: run.ticketOrPr }, Infinity)
          .title}
        @click=${(e: Event) => {
          e.stopPropagation();
          navigateHash(
            isTerminalRunStatus(run.status)
              ? `family/${run.familyId}?run=${encodeURIComponent(run.id)}`
              : `run/${run.id}`,
          );
        }}
      >
        <span class="run-badge-status" style="background:${sc}"></span>
        RUN ${run.id.slice(0, 4)}
        ${currentStep?.name ?? run.status}${currentStep?.detail ? ` · ${currentStep.detail}` : ''}
      </div>
      <div class="run-summary">
        <a
          href=${runFamilyHash(run.familyId)}
          class="run-family-link"
          @click=${(e: Event) => e.stopPropagation()}
        >
          family ${shortFamilyId(run.familyId)}
        </a>
      </div>
      ${run.summary ? html`${renderRunTitle(run, 'run-summary')}` : ''}
    `;
  }

  private renderPrHealth(ph: NonNullable<SlotStatus['prHealth']>) {
    const ciGreen = ph.ciFailed === 0 && ph.ciPending === 0 && ph.ciPassed > 0;
    const ciClass = ph.ciFailed > 0 ? 'ci-fail' : ciGreen ? 'ci-pass' : 'ci-pending';
    const ciLabel =
      ph.ciFailed > 0 ? `${ph.ciFailed} failed` : ciGreen ? 'CI pass' : `${ph.ciPending} pending`;
    return html`
      <div class="pr-health">
        ${ph.conflict ? html`<span class="pr-health-badge conflict">CONFLICT</span>` : ''}
        <span class="pr-health-badge ${ciClass}">${ciLabel}</span>
        <span style="color:${colors.textMuted}">PR #${ph.pr}</span>
      </div>
    `;
  }

  private renderMiniProgress(p: TaskProgressSummary) {
    const pct = p.totalSteps > 0 ? Math.round((p.completedSteps / p.totalSteps) * 100) : 0;
    const label = p.currentPhase
      ? html`<span class="mini-progress-phase">${p.currentPhase}</span>
          ${p.completedSteps}/${p.totalSteps}`
      : html`${p.completedSteps}/${p.totalSteps} done`;
    return html`
      <div class="mini-progress">
        <div class="mini-progress-bar">
          <div class="mini-progress-fill" style="width:${pct}%"></div>
        </div>
        <span class="mini-progress-label">${label}</span>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-card': SlotCard;
  }
}
