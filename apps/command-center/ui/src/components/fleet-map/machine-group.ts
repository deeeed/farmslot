import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  cancelledRunSlotHold,
  fleetDeduplicatedAccounts,
  type FleetPRRepairWorktreeHost,
  type GatewayBuildFacts,
  isTerminalRunStatus,
  machineAccountAttention,
  type MachineHealth,
  type MachineProviderAccountsSnapshot,
  Methods,
  type NodeInfo,
  type ProviderAccountsSnapshot,
  type ProviderRunnerAccountStatus,
  type RunGetResult,
  type RunListRow,
  shortFamilyId,
  type SlotStatus,
  type TaskProgressResult,
  type TaskProgressSummary,
  viewTextField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import {
  fleetBehindDefaultIfBehind,
  fleetSlotBranch,
  fleetSlotParkedWork,
} from '@farmslot/review-dispatch';

import '../shared/cancelled-run-slot-release.js';
import './machine-health-bar.js';
import '../runs/run-pipeline-mini.js';

import { gateway } from '../../gateway-client.js';
import { getProjectSlotTrackingConfigs } from '../../state.js';
import {
  colors,
  fonts,
  lifecycleColor,
  radii,
  shadows,
  spacing,
} from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import {
  dispatchLazyMachineCopilotHandoff,
  isMachineUnhealthy,
} from '../chat/copilot-handoff-health.js';
import {
  flowColor,
  flowLabel,
  formatElapsed,
  runStatusColor,
} from '../runs/run-display-primitives.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { renderRunTitle } from '../shared/run-title.js';
import type { SlotPendingWork } from '../work-graph/work-graph-execution-overlay.js';

import { fleetLazyPanels, renderLazyMachineSetupModal } from './fleet-lazy-panels.js';
import { renderLazyRunPipeline } from './lazy-run-pipeline.js';
import { machineGroupSetupStyles } from './machine-group-setup-styles.js';
import { renderNodeDriftBadge } from './node-drift-badge.js';
import { slotBranchDisplay } from './slot-branch-display.js';
import {
  nativeSessionHrefForReservation,
  renderSlotManualBadge,
  renderSlotQuickActions,
  slotManualSessionStyles,
} from './slot-manual-session-ui.js';
import { renderSlotDisabledReason, slotDisabledReasonStyles } from './slot-status-labels.js';

@customElement('machine-group')
export class MachineGroup extends LitElement {
  @property() machine = '';
  @property({ type: Array }) slots: SlotStatus[] = [];
  @property({ attribute: false }) onlineMachines: Set<string> = new Set();
  @property({ attribute: false }) slotProgress: Map<string, TaskProgressSummary> = new Map();
  @property({ attribute: false }) slotRuns: Map<string, RunListRow> = new Map();
  @property({ attribute: false }) machineHealth?: MachineHealth;
  @property({ attribute: false }) slotThumbnails: Map<string, { data: string; ts: number }> =
    new Map();
  @property({ attribute: false }) slotDecisions: Map<string, number> = new Map();
  @property({ attribute: false }) slotPendingWork: Map<string, SlotPendingWork> = new Map();
  @property({ attribute: false }) nodeInfo?: NodeInfo;
  @property({ attribute: false }) nodeInfoMap: Map<string, NodeInfo> = new Map();
  /** Materialized zero-slot PR repair worktrees on this host; absent hides the strip. */
  @property({ attribute: false }) repairWorktrees?: FleetPRRepairWorktreeHost;
  @property({ attribute: false }) machineHealthMap: Map<string, MachineHealth> = new Map();
  @property() gatewayProtocolVersion = '';
  /** The gateway's releases and build, for the node drift tooltip. */
  @property({ attribute: false }) gatewayBuild: GatewayBuildFacts = {};
  @property() viewMode: 'card' | 'list' = 'card';
  /** Table rows chosen for the fleet's bulk release. */
  @property({ attribute: false }) selectedSlotIds: ReadonlySet<string> = new Set();
  /** Per-machine provider subscription seats (bind + CodexBar mirror). */
  @property({ attribute: false }) providerAccounts?: MachineProviderAccountsSnapshot;
  /** Fleet-wide provider accounts snapshot for deduplicated cross-machine status. */
  @property({ attribute: false }) fleetProviderAccounts?: ProviderAccountsSnapshot;
  /** Last snapshot-fetch failure from the canvas; shown in the Setup modal's empty state. */
  @property({ attribute: false }) providerAccountsError?: string;
  /** True while the canvas has a seat-snapshot fetch in flight for this machine. */
  @property({ type: Boolean }) providerAccountsFetching = false;
  /** False while the gateway is disconnected; Retry and Refresh need a live probe. */
  @property({ type: Boolean }) providerAccountsActionable = true;
  @state() private expandedSlotId: string | null = null;
  /** The expanded slot's run as run.get stores it: the full pipeline renders detail; the row's mini pipeline shows until it lands. */
  private readonly expandedRunDetail = new ResourceQueryController<RunGetResult>(this, () =>
    this.requestUpdate(),
  );
  /** The full pipeline shows steps and child units; the rows above carry only a summary. */
  private readonly expandedRunProgress = new ResourceQueryController<TaskProgressResult>(this, () =>
    this.requestUpdate(),
  );
  /** Accounts panel open (subscription matrix lives under a button, not header clutter). */
  @state() private accountsOpen = false;
  private focusedSetupDialog: HTMLElement | null = null;
  /** One Node Setup at a time: while the modal loads, the other machines' buttons are in reach. */
  private static setupOwner: MachineGroup | null = null;

  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      viewTextField('expandedSlot'),
      () => this.expandedSlotId ?? '',
      (value) => {
        this.expandedSlotId = value || null;
      },
    ),
  ]);

  static styles = [
    slotManualSessionStyles,
    machineGroupSetupStyles,
    slotDisabledReasonStyles,
    // List view: the select cell is always rendered, so choosing rows never moves a column, and the
    // behind cell has a fixed width, so a distance arriving never resizes the other columns.
    css`
      :host {
        display: block;
        min-width: 0;
      }
      .group {
        min-width: 0;
        background: ${unsafeCSS(colors.bgSurface)};
        border: 1px solid ${unsafeCSS(colors.bgCard)};
        border-radius: ${unsafeCSS(radii.lg)};
        padding: ${unsafeCSS(spacing.lg)};
        box-shadow: ${unsafeCSS(shadows.card)};
      }
      .group-header {
        display: flex;
        align-items: center;
        gap: ${unsafeCSS(spacing.md)};
        margin-bottom: ${unsafeCSS(spacing.lg)};
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: ${unsafeCSS(fonts.sizeMd)};
        color: ${unsafeCSS(colors.textPrimary)};
        font-weight: 600;
      }
      .machine-link {
        color: inherit;
        text-decoration: none;
        cursor: pointer;
      }
      .machine-link:hover {
        text-decoration: underline;
      }
      .os-icon {
        font-size: ${unsafeCSS(fonts.sizeSm)};
        color: ${unsafeCSS(colors.textMuted)};
      }
      .slot-count {
        font-size: ${unsafeCSS(fonts.sizeXs)};
        color: ${unsafeCSS(colors.textSecondary)};
        margin-left: auto;
      }
      .node-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 1px 6px;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        letter-spacing: 0.3px;
        font-family: ${unsafeCSS(fonts.mono)};
        cursor: help;
      }
      .node-badge.offline {
        background: rgba(239, 68, 68, 0.15);
        color: #ef4444;
        border: 1px solid rgba(239, 68, 68, 0.4);
      }
      .node-badge.stale,
      .node-badge.drift {
        background: rgba(245, 158, 11, 0.15);
        color: #f59e0b;
        border: 1px solid rgba(245, 158, 11, 0.4);
      }
      .node-badge.incompatible {
        background: rgba(239, 68, 68, 0.15);
        color: #ef4444;
        border: 1px solid rgba(239, 68, 68, 0.4);
      }
      .fleet-ask-copilot-btn {
        padding: 2px 7px;
        border-radius: 3px;
        border: 1px solid ${unsafeCSS(colors.accent)}66;
        background: ${unsafeCSS(colors.accent)}14;
        color: ${unsafeCSS(colors.accent)};
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: 10px;
        font-weight: 600;
        cursor: pointer;
      }
      .fleet-ask-copilot-btn:hover {
        background: ${unsafeCSS(colors.accent)}26;
        border-color: ${unsafeCSS(colors.accent)};
      }
      .slots-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
        gap: ${unsafeCSS(spacing.lg)};
      }
      .run-panel {
        margin-top: ${unsafeCSS(spacing.md)};
        background: ${unsafeCSS(colors.bgCard)};
        border: 1px solid ${unsafeCSS(colors.bgCard)};
        border-radius: ${unsafeCSS(radii.md)};
        padding: ${unsafeCSS(spacing.md)};
        animation: panel-slide 0.15s ease-out;
      }
      @keyframes panel-slide {
        from {
          opacity: 0;
          transform: translateY(-4px);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }
      .run-panel-header {
        display: flex;
        align-items: center;
        gap: ${unsafeCSS(spacing.md)};
        margin-bottom: ${unsafeCSS(spacing.md)};
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: ${unsafeCSS(fonts.sizeSm)};
      }
      .run-panel-id {
        color: ${unsafeCSS(colors.textPrimary)};
        font-weight: 600;
      }
      .run-panel-flow {
        padding: 1px 6px;
        border-radius: 3px;
        font-size: 10px;
        font-weight: 600;
        letter-spacing: 0.5px;
      }
      .run-panel-ticket {
        color: ${unsafeCSS(colors.textSecondary)};
      }
      .run-panel-status {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .run-panel-elapsed {
        color: ${unsafeCSS(colors.textMuted)};
        font-size: ${unsafeCSS(fonts.sizeXs)};
      }
      .run-panel-nav {
        margin-left: auto;
        display: flex;
        gap: ${unsafeCSS(spacing.sm)};
      }
      .nav-btn {
        padding: 2px 8px;
        border-radius: 3px;
        border: 1px solid ${unsafeCSS(colors.textMuted)}44;
        background: transparent;
        color: ${unsafeCSS(colors.textMuted)};
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: 10px;
        cursor: pointer;
      }
      .nav-btn:hover {
        border-color: ${unsafeCSS(colors.accent)};
        color: ${unsafeCSS(colors.accent)};
      }
      .slot-table-scroll {
        max-width: 100%;
        overflow-x: auto;
      }
      .slot-table {
        width: 100%;
        border-collapse: collapse;
        font-family: ${unsafeCSS(fonts.mono)};
        font-size: ${unsafeCSS(fonts.sizeSm)};
      }
      .slot-table th {
        text-align: left;
        font-size: ${unsafeCSS(fonts.sizeXs)};
        color: ${unsafeCSS(colors.textMuted)};
        padding: 4px 8px;
        border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
        font-weight: 400;
        white-space: nowrap;
      }
      .slot-row {
        cursor: pointer;
        transition: background 0.1s;
      }
      .slot-row:hover {
        background: ${unsafeCSS(colors.bgCardHover)};
      }
      .slot-row td {
        padding: 6px 8px;
        border-bottom: 1px solid ${unsafeCSS(colors.bgCard)}22;
        vertical-align: middle;
        white-space: nowrap;
      }
      .slot-table .select-cell {
        width: 16px;
        padding-right: 0;
      }
      .select-cell input {
        margin: 0;
        vertical-align: middle;
        cursor: pointer;
      }
      .slot-row .lc-dot {
        display: inline-block;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        margin-right: 6px;
        vertical-align: middle;
      }
      .slot-row .slot-name {
        color: ${unsafeCSS(colors.textPrimary)};
        font-weight: 600;
      }
      .slot-row .flow-pill {
        padding: 1px 5px;
        border-radius: 3px;
        font-size: 9px;
        font-weight: 600;
        letter-spacing: 0.3px;
      }
      .slot-row .summary-cell {
        color: ${unsafeCSS(colors.textSecondary)};
        max-width: 350px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .slot-row .progress-cell {
        min-width: 80px;
      }
      .slot-row .progress-bar {
        display: inline-block;
        width: 60px;
        height: 4px;
        background: ${unsafeCSS(colors.bgSurface)};
        border-radius: 2px;
        overflow: hidden;
        vertical-align: middle;
        margin-right: 4px;
      }
      .slot-row .progress-fill {
        height: 100%;
        background: ${unsafeCSS(colors.accent)};
        border-radius: 2px;
      }
      .slot-row.expanded {
        background: ${unsafeCSS(colors.accent)}08;
      }
      .slot-row.expanded td:first-child {
        border-left: 2px solid ${unsafeCSS(colors.accent)};
      }
      .slot-row.working {
        background: rgba(245, 158, 11, 0.05);
        animation: row-pulse 2.5s ease-in-out infinite;
      }
      @keyframes row-pulse {
        0%,
        100% {
          background: rgba(245, 158, 11, 0.05);
        }
        50% {
          background: rgba(245, 158, 11, 0.1);
        }
      }
      .slot-row.working td:first-child {
        border-left: 2px solid #f59e0b;
      }
      .lc-text {
        font-size: ${unsafeCSS(fonts.sizeXs)};
        font-weight: 600;
      }
      .working-spinner {
        display: inline-block;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #f59e0b;
        margin-left: 5px;
        vertical-align: middle;
        animation: dot-blink 1.2s ease-in-out infinite;
      }
      @keyframes dot-blink {
        0%,
        100% {
          opacity: 1;
          transform: scale(1);
        }
        50% {
          opacity: 0.35;
          transform: scale(0.65);
        }
      }
      .slot-row .muted {
        color: ${unsafeCSS(colors.textMuted)};
        font-size: ${unsafeCSS(fonts.sizeXs)};
      }
      .slot-row .behind-cell {
        display: inline-block;
        width: 16ch;
        vertical-align: middle;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .slot-row .parked-work {
        height: 1.3em;
        line-height: 1.3;
        font-size: 11px;
        white-space: nowrap;
        color: var(--text-secondary, #888);
      }
      .slot-row .branch-cell {
        color: ${unsafeCSS(colors.accent)};
        font-size: ${unsafeCSS(fonts.sizeXs)};
        max-width: 160px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .slot-row .branch-cell.main,
      .slot-row .branch-cell.tracking {
        color: ${unsafeCSS(colors.textMuted)};
      }
      .slot-row .branch-cell.stale {
        color: ${unsafeCSS(colors.accent)};
      }
    `,
  ];

  private getOsIcon(): string {
    if (!this.slots.length) return '?';
    const platform = this.slots[0].platform;
    return platform === 'ios' ? 'mac' : 'lnx';
  }

  private handleSlotExpand(slotId: string) {
    this.expandedSlotId = this.expandedSlotId === slotId ? null : slotId;
  }

  private get groupMachines(): string[] {
    return [...new Set(this.slots.map((s) => s.machine))];
  }

  private orderedRunners(): ProviderRunnerAccountStatus[] {
    const snap = this.providerAccounts;
    if (!snap?.runners?.length) return [];
    return snap.runners;
  }

  /** Sync light-DOM attrs for recipes without cluttering the header. */
  private syncProviderAccountAttrs() {
    const runners = this.orderedRunners();
    if (!runners.length) {
      this.removeAttribute('data-provider-chips');
      this.removeAttribute('data-provider-emails');
      this.removeAttribute('data-testid');
      return;
    }
    const chipSummary = runners.map((r) => this.providerRowPlainText(r)).join(' ');
    this.setAttribute('data-provider-chips', chipSummary);
    const emails = runners
      .map((r) => r.usage?.accountEmail)
      .filter((e): e is string => Boolean(e))
      .join(' ');
    if (emails) this.setAttribute('data-provider-emails', emails);
    else this.removeAttribute('data-provider-emails');
    this.setAttribute('data-testid', 'machine-provider-accounts');
  }

  private providerRowPlainText(r: ProviderRunnerAccountStatus): string {
    if (r.inventory)
      return `${r.runner}:${r.inventory.status} ${r.inventory.accounts.map((a) => `${a.provider}:${a.status}`).join(' ')}`;
    let base: string;
    if (r.status === 'unsupported' && !r.usage?.accountEmail) {
      base = `${r.runner}:—`;
    } else if (r.status === 'error' && !r.usage?.accountEmail) {
      base = `${r.runner}:err`;
    } else if (r.status === 'unknown') {
      base = `${r.runner}:?`;
    } else if (r.status === 'ambient' || r.activeLabel === 'ambient') {
      base = `${r.runner}:ambient`;
    } else {
      base = `${r.runner}:${r.activeLabel ?? '?'}`;
    }
    if (r.usage?.accountEmail) base += ` ${r.usage.accountEmail}`;
    if (r.usage?.remainingPercent != null) base += ` ${Math.round(r.usage.remainingPercent)}%`;
    if (r.cooling?.length) base += ' cool';
    return base;
  }

  private accountsSummaryDotClass(): string {
    const attention = machineAccountAttention(this.orderedRunners(), Date.now());
    return attention.tone === 'ok' ? '' : attention.tone;
  }

  /** Compact header control — surfaces critical auth/quota alerts without dumping full tables. */
  private setupButtonLabel(): string {
    return 'Setup';
  }

  private openSetup() {
    MachineGroup.setupOwner?.dismissSetup();
    MachineGroup.setupOwner = this;
    this.accountsOpen = true;
    // On the window, because focus can be anywhere while the modal loads.
    window.addEventListener('keydown', this.onSetupKeydown);
    void fleetLazyPanels.load('machine-setup-modal');
    // Every open asks the canvas for a fresh snapshot: the map is only
    // fetched on machine-set changes, so a node that reconnected after
    // the last fetch would otherwise show stale/empty seats forever.
    this.requestProviderAccounts(false);
  }

  private dismissSetup() {
    if (!this.accountsOpen) return;
    this.accountsOpen = false;
    MachineGroup.setupOwner = null;
    window.removeEventListener('keydown', this.onSetupKeydown);
  }

  private closeSetup = () => {
    this.dismissSetup();
    this.renderRoot.querySelector<HTMLElement>('.setup-btn')?.focus();
  };

  private onSetupKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented) this.closeSetup();
  };

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.dismissSetup();
  }

  private requestProviderAccounts(force: boolean) {
    this.dispatchEvent(
      new CustomEvent('provider-accounts-refresh', {
        bubbles: true,
        composed: true,
        detail: { machine: this.machine, ...(force ? { force } : {}) },
      }),
    );
  }

  /**
   * The modal loads on first use, so focus moves when a dialog appears: the modal, or its load
   * error.
   */
  private focusOpenedSetup() {
    const dialog = this.accountsOpen
      ? this.renderRoot.querySelector<HTMLElement>(
          '.setup-modal, [data-lazy-overlay-error] [role="dialog"]',
        )
      : null;
    if (dialog !== this.focusedSetupDialog) dialog?.focus();
    this.focusedSetupDialog = dialog;
  }

  private renderProviderAccounts() {
    this.syncProviderAccountAttrs();
    const runners = this.orderedRunners();
    const nowMs = Date.now();
    const attention = machineAccountAttention(runners, nowMs);
    const fleetAccounts = this.fleetProviderAccounts
      ? fleetDeduplicatedAccounts(this.fleetProviderAccounts, nowMs)
      : [];
    // The button renders even with no snapshot. Hiding it when the fetch failed
    // (or hadn't run) made a merged feature invisible with no trace — the modal
    // is where an empty/failed snapshot gets explained and retried, and a modal
    // nobody can open explains nothing.
    return html`
      <button
        type="button"
        class="setup-btn ${this.accountsOpen ? 'open' : ''}"
        data-testid="machine-accounts-btn"
        title="Node setup — runner seats & subscription bind for ${this.machine}"
        @click=${(e: Event) => {
          e.stopPropagation();
          if (this.accountsOpen) this.closeSetup();
          else this.openSetup();
        }}
      >
        <span class="dot ${this.accountsSummaryDotClass()}"></span>
        ${this.setupButtonLabel()}
        ${attention.badge
          ? html`<span class="attn ${attention.tone}" data-testid="machine-accounts-attention"
              >${attention.badge}</span
            >`
          : nothing}
      </button>
      ${this.accountsOpen
        ? renderLazyMachineSetupModal({
            machine: this.machine,
            runners,
            fleetAccounts,
            checkedAt: this.providerAccounts?.checkedAt,
            fetching: this.providerAccountsFetching,
            error: this.providerAccountsError,
            actionable: this.providerAccountsActionable,
            onClose: this.closeSetup,
            onRefresh: (force) => this.requestProviderAccounts(force),
            host: this,
          })
        : nothing}
    `;
  }

  private renderNodeBadge() {
    const machines = this.groupMachines;
    const offlineMachines = machines.filter((m) => !this.onlineMachines.has(m));
    const onlineMachines = machines.filter((m) => this.onlineMachines.has(m));

    // Check version mismatches on online machines
    for (const m of onlineMachines) {
      const info = this.nodeInfo ?? this.nodeInfoMap.get(m);
      if (
        info &&
        info.versionMatch === false &&
        info.protocolVersion &&
        this.gatewayProtocolVersion
      ) {
        const deployHint = `bash scripts/deploy-node.sh ${m}`;
        const title = `${info.compatibilityReason ?? 'The gateway reports incompatible peer versions.'}\nUpdate:\n${deployHint}`;
        return html`<span class="node-badge incompatible" title="${title}"
          >NODE INCOMPATIBLE</span
        >`;
      }
    }

    // An offline node outranks drift: its badge below says why the machine is degraded.
    if (offlineMachines.length === 0) {
      for (const m of onlineMachines) {
        const info = this.nodeInfo ?? this.nodeInfoMap.get(m);
        const drift = renderNodeDriftBadge(m, info, this.gatewayBuild);
        if (drift !== nothing) return drift;
      }
      return nothing;
    }

    // A machine with no connected node is DEGRADED, not down: its slots still run
    // (local execution goes through the gateway), but there is no live device feed /
    // file-watch / metrics until a node connects. Local host: `farmslot up` co-launches
    // it. Remote: deploy-node.sh.
    const fixHint =
      'Slots still run; live device feed / file-watch / metrics are unavailable until a node connects.\nLocal host: restart `farmslot up`.\nRemote:';

    if (offlineMachines.length === machines.length) {
      const hint = machines.map((m) => `bash scripts/deploy-node.sh ${m}`).join('\n');
      return html`<span
        class="node-badge stale"
        title="Node not connected — degraded. ${fixHint}
${hint}"
        >NODE DEGRADED</span
      >`;
    }

    // Mixed: show per-machine degraded badges
    return offlineMachines.map((m) => {
      const deployHint = `bash scripts/deploy-node.sh ${m}`;
      return html`<span
        class="node-badge stale"
        title="Node not connected for ${m} — degraded. ${fixHint}
${deployHint}"
        >${m} DEGRADED</span
      >`;
    });
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    super.willUpdate(changed);
    const run = this.expandedSlotId ? this.slotRuns.get(this.expandedSlotId) : undefined;
    this.expandedRunDetail.setQuery(
      run
        ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: run.id, view: 'snapshot' })
        : undefined,
    );
    // The same slot and run the summary row reads, so the pipeline shows that row's checklist.
    const slot = this.slots.find((entry) => entry.slot === this.expandedSlotId);
    this.expandedRunProgress.setQuery(
      run && slot && this.slotProgress.has(slot.slot)
        ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
            slotId: slot.slot,
            ...(slot.currentRunId ? { runId: slot.currentRunId } : {}),
          })
        : undefined,
    );
  }

  protected override updated(): void {
    this.focusOpenedSetup();
  }

  private unhealthyMachineTargets(): MachineHealth[] {
    if (this.machineHealth) {
      return isMachineUnhealthy(this.machineHealth) ? [this.machineHealth] : [];
    }
    const targets: MachineHealth[] = [];
    for (const machineName of this.groupMachines) {
      const health: MachineHealth | undefined =
        this.machineHealthMap.get(machineName) ??
        (!this.onlineMachines.has(machineName)
          ? { machine: machineName, online: false, headroom: 'red' }
          : undefined);
      if (health && isMachineUnhealthy(health)) targets.push(health);
    }
    return targets;
  }

  private askCopilotAboutMachine(health: MachineHealth) {
    if (gateway.workspaceAccess !== 'farm') return;
    void dispatchLazyMachineCopilotHandoff(this, health);
  }

  private renderAskCopilotControls() {
    if (gateway.workspaceAccess !== 'farm') return nothing;
    const targets = this.unhealthyMachineTargets();
    if (targets.length === 0) return nothing;
    return targets.map(
      (health) => html`
        <button
          type="button"
          class="fleet-ask-copilot-btn"
          data-testid="fleet-ask-copilot"
          data-machine=${health.machine}
          @click=${() => this.askCopilotAboutMachine(health)}
        >
          ${targets.length > 1 ? `Ask Co-Pilot (${health.machine})` : 'Ask Co-Pilot'}
        </button>
      `,
    );
  }

  render() {
    const expandedRun = this.expandedSlotId ? this.slotRuns.get(this.expandedSlotId) : null;
    return html`
      <div class="group">
        <div class="group-header">
          <span class="os-icon">[${this.getOsIcon()}]</span>
          <a class="machine-link" href="#config/${this.machine}">${this.machine}</a>
          ${this.machineHealth
            ? html`<machine-health-bar .health=${this.machineHealth}></machine-health-bar>`
            : this.groupMachines.map((m) => {
                const h = this.machineHealthMap.get(m);
                return h ? html`<machine-health-bar .health=${h}></machine-health-bar>` : nothing;
              })}
          ${this.renderNodeBadge()} ${this.renderAskCopilotControls()}
          ${this.renderProviderAccounts()}
          <span class="slot-count"
            >${this.slots.length} slot${this.slots.length !== 1 ? 's' : ''}</span
          >
        </div>
        ${this.repairWorktrees?.count
          ? renderLazyView(
              fleetLazyPanels,
              'pr-repair-worktrees-strip',
              () =>
                html`<pr-repair-worktrees-strip
                  .host=${this.repairWorktrees}
                ></pr-repair-worktrees-strip>`,
              this,
            )
          : nothing}
        ${this.viewMode === 'list' ? this.renderListView() : this.renderCardView()}
        ${expandedRun && this.expandedSlotId
          ? this.renderRunPanel(expandedRun, this.expandedSlotId)
          : nothing}
      </div>
    `;
  }

  private renderCardView() {
    return html`
      <div class="slots-grid">
        ${this.slots.map(
          (s) =>
            html`<slot-card
              .slotData=${s}
              ?nodeOnline=${this.onlineMachines.has(s.machine)}
              .progress=${this.slotProgress.get(s.slot)}
              .linkedRun=${this.slotRuns.get(s.slot)}
              .thumbnailData=${this.slotThumbnails.get(s.slot)}
              .pendingDecisions=${this.slotDecisions.get(s.slot) ?? 0}
              .pendingWork=${this.slotPendingWork.get(s.slot)}
              ?expanded=${this.expandedSlotId === s.slot}
              @slot-expand=${(e: CustomEvent) => this.handleSlotExpand(e.detail.slotId)}
            ></slot-card>`,
        )}
      </div>
    `;
  }

  private emitSelection(slotIds: string[], selected: boolean) {
    this.dispatchEvent(
      new CustomEvent('fleet-selection-change', {
        detail: { slotIds, selected },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private renderListView() {
    const chosen = this.slots.filter((s) => this.selectedSlotIds.has(s.slot)).length;
    const all = chosen > 0 && chosen === this.slots.length;
    return html`
      <div class="slot-table-scroll">
        <table class="slot-table">
          <thead>
            <tr>
              <th class="select-cell">
                <input
                  type="checkbox"
                  aria-label="Select all slots on ${this.machine}"
                  .checked=${all}
                  .indeterminate=${chosen > 0 && !all}
                  @change=${(e: Event) =>
                    this.emitSelection(
                      this.slots.map((s) => s.slot),
                      (e.target as HTMLInputElement).checked,
                    )}
                />
              </th>
              <th>Slot</th>
              <th>State</th>
              <th>Flow</th>
              <th>Ticket</th>
              <th>Summary</th>
              <th>Lane</th>
              <th>Identity</th>
              <th>Progress</th>
              <th>Model</th>
              <th>Branch</th>
              <th>Behind</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${this.slots.map((s) => this.renderListRow(s))}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderListRow(s: SlotStatus) {
    const run = this.slotRuns.get(s.slot);
    const progress = this.slotProgress.get(s.slot);
    const lc = lifecycleColor(s.lifecycle);
    const pct =
      progress && progress.totalSteps > 0
        ? Math.round((progress.completedSteps / progress.totalSteps) * 100)
        : 0;
    const isExpanded = this.expandedSlotId === s.slot;
    const hasRun = !!run;
    const isWorking = s.lifecycle === 'busy' && s.phase === 'working';
    const cancelledHold = cancelledRunSlotHold(s);
    const checkedOut = fleetSlotBranch(s);
    const behind = fleetBehindDefaultIfBehind(s);
    const branch = slotBranchDisplay({ ...s, branch: checkedOut }, getProjectSlotTrackingConfigs());
    const branchLabel = branch.label;
    const branchClass =
      branch.tone === 'baseline'
        ? 'branch-cell main'
        : branch.tone === 'tracking'
          ? 'branch-cell tracking'
          : 'branch-cell stale';

    return html`
      <tr
        class="slot-row ${isExpanded ? 'expanded' : ''} ${isWorking ? 'working' : ''}"
        @click=${() => {
          if (hasRun) {
            this.handleSlotExpand(s.slot);
          } else {
            navigateHash(`slot/${s.slot}`);
          }
        }}
      >
        <td class="select-cell" @click=${(e: Event) => e.stopPropagation()}>
          <input
            type="checkbox"
            aria-label="Select ${s.slot}"
            .checked=${this.selectedSlotIds.has(s.slot)}
            @change=${(e: Event) =>
              this.emitSelection([s.slot], (e.target as HTMLInputElement).checked)}
          />
        </td>
        <td>
          <span class="lc-dot" style="background:${lc}"></span
          ><span class="slot-name">${s.slot.replace(`${this.machine}-`, '')}</span>
        </td>
        <td>
          ${s.manualReservation
            ? renderSlotManualBadge(s)
            : html`<span class="lc-text" style="color:${lc}">${s.lifecycle}</span>`}
          ${renderSlotDisabledReason(s, this.onlineMachines.has(s.machine))}
          ${isWorking
            ? html`<span class="working-spinner" title="Agent actively working"></span>`
            : ''}
          ${cancelledHold
            ? html`<cancelled-run-slot-release .hold=${cancelledHold}></cancelled-run-slot-release>`
            : ''}
        </td>
        <td>
          ${run
            ? html`<span
                class="flow-pill"
                style="background:${flowColor(run.flowType)}22; color:${flowColor(run.flowType)}"
                >${flowLabel(run.flowType)}</span
              >`
            : html`<span class="muted">-</span>`}
        </td>
        <td>${run?.ticketOrPr ?? s.taskId ?? html`<span class="muted">-</span>`}</td>
        <td class="summary-cell">${run ? renderRunTitle(run) : ''}</td>
        <td class="muted">
          ${run?.lane ?? s.currentLane ?? '-'}${run?.variant
            ? `/${run.variant}`
            : s.currentVariant
              ? `/${s.currentVariant}`
              : ''}
        </td>
        <td class="muted">
          ${this.slotPendingWork.get(s.slot)?.queued.length
            ? `${this.slotPendingWork.get(s.slot)?.queued.length} queued`
            : s.currentRunId && !s.currentFamilyId
              ? 'legacy-id'
              : '-'}
        </td>
        <td class="progress-cell">
          ${progress
            ? html`
                <span class="progress-bar"
                  ><span class="progress-fill" style="width:${pct}%"></span
                ></span>
                <span class="muted">${progress.completedSteps}/${progress.totalSteps}</span>
              `
            : html`<span class="muted">-</span>`}
        </td>
        <td class="muted">${s.model ?? run?.metrics?.model ?? '-'}</td>
        <td class="${branchClass}" title="${checkedOut}">
          ${branchLabel}
          <div class="parked-work" title=${s.parkedWork?.latestRef ?? ''}>
            ${fleetSlotParkedWork(s) ?? ''}
          </div>
        </td>
        <td class="muted">
          <span class="behind-cell" title=${behind ?? ''}>${behind ?? ''}</span>
        </td>
        <td style="white-space:nowrap">
          ${this.renderRowQuickActions(s, run)}
          <button
            class="nav-btn"
            data-testid="runtime-capabilities-open-${s.slot}"
            @click=${(e: Event) => {
              e.stopPropagation();
              navigateHash(`slot/${s.slot}?activity=info`);
            }}
            title="Open runtime capabilities"
          >
            Capabilities
          </button>
          <button
            class="nav-btn"
            @click=${(e: Event) => {
              e.stopPropagation();
              navigateHash(`terminal/${s.slot}`);
            }}
            title="Terminal"
          >
            &gt;_
          </button>
          <button
            class="nav-btn"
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
            title="Slot actions (refresh, recycle, release...)"
          >
            &#x22EF;
          </button>
        </td>
      </tr>
    `;
  }

  private renderRowQuickActions(s: SlotStatus, run?: RunListRow) {
    return renderSlotQuickActions({
      slot: s,
      linkedRun: run,
      inline: true,
      onNewSession: (slot) =>
        this.dispatchEvent(
          new CustomEvent('slot-new-session', { detail: { slot }, bubbles: true, composed: true }),
        ),
      onOpenSession: (_slot, reservation) =>
        navigateHash(nativeSessionHrefForReservation(reservation)),
      onReleaseManual: (slot, reservation) =>
        this.dispatchEvent(
          new CustomEvent('slot-release-manual', {
            detail: { slot, reservation },
            bubbles: true,
            composed: true,
          }),
        ),
      onOpenRun: (activeRun) =>
        navigateHash(
          isTerminalRunStatus(activeRun.status)
            ? `family/${activeRun.familyId}?run=${encodeURIComponent(activeRun.id)}`
            : `run/${activeRun.id}`,
        ),
    });
  }

  private renderRunPanel(run: RunListRow, slotId: string) {
    const detail = this.expandedRunDetail.belongsToWorkspace
      ? this.expandedRunDetail.state.data?.run
      : undefined;
    const fc = flowColor(run.flowType);
    const sc = runStatusColor(run.status);
    const elapsed = run.createdAt ? formatElapsed(run.createdAt) : '';
    const tp = this.slotProgress.get(slotId);
    return html`
      <div class="run-panel">
        <div class="run-panel-header">
          <span class="run-panel-status" style="background:${sc}"></span>
          <span class="run-panel-id">RUN ${run.id.slice(0, 4)}</span>
          <span class="run-panel-flow" style="background:${fc}22; color:${fc}"
            >${flowLabel(run.flowType)}</span
          >
          <span
            class="run-panel-flow"
            style="background:${colors.textMuted}22; color:${colors.textMuted}"
            >${run.lane}</span
          >
          ${run.variant
            ? html`<span
                class="run-panel-flow"
                style="background:${colors.accent}22; color:${colors.accent}"
                >${run.variant}</span
              >`
            : nothing}
          <span
            class="run-panel-flow"
            style="background:${colors.bgCard}22; color:${colors.textMuted}"
            >family:${shortFamilyId(run.familyId)}</span
          >
          ${run.parentRunId
            ? html`<span
                class="run-panel-flow"
                style="background:${colors.bgCard}22; color:${colors.textMuted}"
                >parent:${run.parentRunId.slice(0, 8)}</span
              >`
            : nothing}
          ${run.familyRootTicketOrPr
            ? html`<span class="run-panel-ticket">${run.familyRootTicketOrPr}</span>`
            : nothing}
          ${run.ticketOrPr
            ? html`<span class="run-panel-ticket">${run.ticketOrPr}</span>`
            : nothing}
          ${run.summary ? html`${renderRunTitle(run)}` : nothing}
          ${elapsed ? html`<span class="run-panel-elapsed">${elapsed}</span>` : nothing}
          <div class="run-panel-nav">
            <button
              class="nav-btn"
              @click=${() => {
                navigateHash(
                  `family/${run.familyId}${isTerminalRunStatus(run.status) ? `?run=${encodeURIComponent(run.id)}` : ''}`,
                );
              }}
              title="Retrospective"
            >
              Retro
            </button>
            <button
              class="nav-btn"
              @click=${() => {
                navigateHash(`slot/${slotId}`);
              }}
              title="Open slot view"
            >
              Open
            </button>
            <button
              class="nav-btn"
              @click=${() => {
                navigateHash(`terminal/${slotId}`);
              }}
              title="Open terminal"
            >
              &gt;_
            </button>
            <button
              class="nav-btn"
              @click=${() => {
                navigateHash(
                  isTerminalRunStatus(run.status)
                    ? `family/${run.familyId}?run=${encodeURIComponent(run.id)}`
                    : `run/${run.id}`,
                );
              }}
              title=${isTerminalRunStatus(run.status) ? 'Open retrospective' : 'Full run detail'}
            >
              &gt;&gt;
            </button>
          </div>
        </div>
        ${detail?.id === run.id
          ? renderLazyRunPipeline(detail, this.expandedRunProgress, this)
          : html`<run-pipeline-mini
              .run=${run}
              .steps=${run.steps}
              .flowType=${run.flowType}
              .taskProgress=${tp}
            ></run-pipeline-mini>`}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'machine-group': MachineGroup;
  }
}
