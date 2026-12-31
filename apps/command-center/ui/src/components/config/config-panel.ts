import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import type {
  ConfigPoolRawResult,
  ConfigPoolsResult,
  ConfigPoolUpdateResult,
  ConfigProjectAutoRecoveryUpdateResult,
  ConfigProjectResult,
  ConfigProjectsResult,
  NotificationCategory,
  NotificationPreferences,
  PoolConfig,
  ProjectConfig,
  ProjectLearningsDocument,
  ProviderAccountsSnapshotResult,
  SlotStatus,
} from '@farmslot/protocol';
import {
  isNotificationSnoozed,
  Methods,
  NOTIFICATION_CATEGORY_DEFINITIONS,
  NOTIFICATION_SNOOZE_PRESETS,
  subscriptionsHash,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './config-native-profiles-section.js';
import './dispatch-preferences-section.js';
import './microphone-test.js';
import './external-file-settings-section.js';
import './farm-integration-maturity.js';
import './features-settings-section.js';
import './llm-config.js';
import './quick-asks-config-section.js';
import './template-viewer.js';
import './slot-toggle.js';
import './slot-overrides-editor.js';
import '../flow-graph/flow-graph.js';
import '../project-packs/farm-source-settings.js';
import '../shared/source-status-panel.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState, type GlobalFilters, subscribe } from '../../state.js';
import { renderMarkdown } from '../../utils/markdown.js';
import {
  clearNotificationSnooze,
  getNotificationPermissionState,
  getNotificationPreferences,
  NOTIFICATION_PERMISSION_META,
  NOTIFICATION_PREFERENCES_CHANGED,
  type NotificationPermissionState,
  requestPermission,
  sendTestNotification,
  setNotificationPreferences,
  snoozeNotifications,
} from '../../utils/notifications.js';
import { navigateHash } from '../../utils/url-state.js';
import { fleetSeatsQuery } from '../fleet-map/fleet-seats-query.js';
import { gatewayMediaHtml } from '../shared/gateway-media-src.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { renderRunnerAccountInventory } from '../shared/runner-account-inventory.js';

import {
  type AutoRecoveryDraft,
  autoRecoveryDraftFromProject,
  autoRecoveryModeDetail,
  autoRecoveryModeLabel,
  type AutoRecoveryPreset,
  autoRecoveryPresetPatch,
  autoRecoveryUpdateFromDraft,
} from './config-panel-auto-recovery-model.js';
import { CONFIG_PANEL_IA_CSS } from './config-panel-ia-styles.js';
import { configPanelLoadingStyle, renderConfigPanelStyles } from './config-panel-styles.js';
import {
  type ConfigPanelFlowsState,
  type ConfigPanelSelection,
  type ConfigProjectTab,
  formatConfigPanelRoute,
  parseConfigPanelRoute,
} from './config-panel-url-state.js';
import type { ConfigSidebarPolicyId } from './config-search-model.js';
import { renderSettingsOverview } from './config-settings-overview.js';
import { renderConfigSidebar } from './config-sidebar.js';
import { CONFIG_TIP_CSS, renderConfigHelp } from './config-tooltip.js';
import { renderRunnerQuota } from './seat-quota-rows.js';
import {
  SETTING_SPOTLIGHT_CSS,
  SettingSpotlightController,
  settingsTargetForHash,
} from './setting-spotlight.js';

type PoolViewMode = 'structured' | 'editor';
type ProjectTab = ConfigProjectTab;

function pathForProjectLearnings(project: string): string {
  return `projects/${project}/learnings/LEARNINGS.md`;
}

@customElement('config-panel')
export class ConfigPanel extends LitElement {
  @property() initialPath = '';
  @state() private _pools: PoolConfig[] = [];
  @state() private _flowsState: ConfigPanelFlowsState = {
    flowType: 'fix-bug',
    mode: 'interactive',
    laneMode: 'phase',
    project: '',
  };
  @state() private _projects: ProjectConfig[] = [];
  @state() private _selection: ConfigPanelSelection | null = null;
  @state() private _loading = true;
  @state() private _poolViewMode: PoolViewMode = 'structured';
  @state() private _editorContent = '';
  @state() private _editorDirty = false;
  /** The pool file as the editor's text started, so a save never drops what changed since. */
  private _editorBase = '';
  @state() private _editorError = '';
  private _editorMachine?: string;
  private _editorWorkspace?: string;
  private _editorRequest = 0;
  @state() private _saving = false;
  @state() private _projectTab: ProjectTab = 'config';
  @state() private _filters: GlobalFilters = { projects: [], machines: [] };
  @state() private _fleetSlots: SlotStatus[] = [];
  @state() private _autoRecoveryDraft: AutoRecoveryDraft | null = null;
  @state() private _autoRecoveryDirty = false;
  private _autoRecoverySource?: ProjectConfig;
  @state() private _autoRecoverySaving = false;
  @state() private _autoRecoveryError = '';
  @state() private _projectLearnings = new Map<string, ProjectLearningsDocument>();
  @state() private _projectLearningsLoading = false;
  @state() private _projectLearningsError = '';
  @state() private _notificationPrefs: NotificationPreferences = getNotificationPreferences();
  @state() private _notificationPermission: NotificationPermissionState =
    getNotificationPermissionState();
  @state() private _testNotificationStatus = '';
  @state() private _sidebarQuery = '';

  constructor() {
    super();
    new SettingSpotlightController(this, { sections: ['notifications'] });
  }

  // Light DOM so Monaco CSS works
  protected override createRenderRoot() {
    return this;
  }

  private readonly _poolsQuery = new ResourceQueryController<ConfigPoolsResult>(this, () =>
    this.applyConfiguration(),
  );
  private readonly _projectsQuery = new ResourceQueryController<ConfigProjectsResult>(this, () =>
    this.applyConfiguration(),
  );
  private readonly _poolRawQuery = new ResourceQueryController<ConfigPoolRawResult>(
    this,
    (state) => {
      const workspace = getResourceWorkspaceKey();
      if (workspace !== this._editorWorkspace) {
        this._editorWorkspace = workspace;
        this._editorContent = '';
        this._editorDirty = false;
        this._editorError = '';
      }
      if (this._selection?.kind !== 'pool' || this._selection.machine !== this._editorMachine)
        return;
      if (state.data && !this._editorDirty) this._editorContent = this._editorBase = state.data.raw;
    },
  );
  private readonly _projectQuery = new ResourceQueryController<ConfigProjectResult>(this, () => {
    const state = this._projectQuery.state;
    if (!state.data) this._projectLearnings = new Map();
    else
      this._projectLearnings = new Map(this._projectLearnings).set(
        state.data.project.name,
        state.data.learnings,
      );
    this._projectLearningsLoading = state.status === 'loading';
    this._projectLearningsError = state.error?.message ?? '';
  });
  @state() private _configurationError = '';

  private applyConfiguration(): void {
    this._pools = this._poolsQuery.belongsToWorkspace
      ? (this._poolsQuery.state.data?.pools ?? [])
      : [];
    this._projects = this._projectsQuery.belongsToWorkspace
      ? (this._projectsQuery.state.data?.projects ?? [])
      : [];
    if (!this._projectsQuery.belongsToWorkspace || !this._projectsQuery.state.data)
      this._autoRecoverySource = undefined;
    this._loading =
      !this._pools.length &&
      !this._projects.length &&
      [this._poolsQuery.state, this._projectsQuery.state].some(
        (value) => value.status === 'loading',
      );
    this._configurationError = [
      this._poolsQuery.state.error?.message,
      this._projectsQuery.state.error?.message,
    ]
      .filter(Boolean)
      .join('; ');
    if (!this._selection) {
      if (this.initialPath) this._selection = this._parseInitialPath(this.initialPath);
      else if (this.filteredPools[0])
        this._selection = { kind: 'pool', machine: this.filteredPools[0].machine };
      else if (this.filteredProjects[0])
        this._selection = { kind: 'project', name: this.filteredProjects[0].name };
    }
  }
  private get configurationCurrent(): boolean {
    return this._poolsQuery.ready && this._projectsQuery.ready;
  }
  /** The selected machine's runner seats, shared with the fleet map's Setup modal. */
  private readonly _seatsQuery = new ResourceQueryController<ProviderAccountsSnapshotResult>(this);
  @state() private _seatsRefreshing = false;
  @state() private _seatsRefreshError = '';
  private get configurationAge(): string {
    const state = this._projectsQuery.state;
    if (state.status !== 'stale' || !state.observedAt) return '';
    return `Saved projects, ${Math.max(0, Math.floor((Date.now() - state.observedAt) / 1000))}s old. Actions wait for a current read.`;
  }
  private _stateUnsub?: () => void;
  private _snoozeTimer?: ReturnType<typeof setTimeout>;

  private _syncSnoozeTimer(): void {
    clearTimeout(this._snoozeTimer);
    this._snoozeTimer = undefined;
    if (
      !isNotificationSnoozed(this._notificationPrefs) ||
      this._notificationPrefs.snoozedUntilMs === null
    ) {
      return;
    }
    const remainingMs = Math.max(
      250,
      Math.min(this._notificationPrefs.snoozedUntilMs - Date.now() + 250, 60 * 60_000),
    );
    this._snoozeTimer = setTimeout(() => {
      this._notificationPrefs = getNotificationPreferences();
      this._syncSnoozeTimer();
      this.requestUpdate();
    }, remainingMs);
  }

  private _onNotificationPreferencesChanged = () => {
    this._notificationPrefs = getNotificationPreferences();
    this._notificationPermission = getNotificationPermissionState();
    this._syncSnoozeTimer();
  };

  /** A settings link also leaves a machine or project picked here, which `initialPath` misses. */
  private _openSettingsTarget = () => {
    if (!settingsTargetForHash() || this._selection?.kind === 'settings') return;
    this.leavePoolEditor();
    this._selection = { kind: 'settings' };
  };

  connectedCallback() {
    super.connectedCallback();
    this._openSettingsTarget();
    window.addEventListener('hashchange', this._openSettingsTarget);
    this._notificationPrefs = getNotificationPreferences();
    this._notificationPermission = getNotificationPermissionState();
    this._syncSnoozeTimer();
    window.addEventListener(
      NOTIFICATION_PREFERENCES_CHANGED,
      this._onNotificationPreferencesChanged,
    );
    const s = getState();
    this._filters = s.globalFilters;
    this._fleetSlots = s.fleet?.slots ?? [];
    this._poolsQuery.setQuery(resourceQuery<ConfigPoolsResult>(Methods.CONFIG_POOLS));
    this._projectsQuery.setQuery(resourceQuery<ConfigProjectsResult>(Methods.CONFIG_PROJECTS));
    // Track global filter + fleet changes (fleet needed for slot lifecycle in toggle)
    this._stateUnsub = subscribe((s) => {
      this._filters = s.globalFilters;
      this._fleetSlots = s.fleet?.slots ?? [];
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this._openSettingsTarget);
    clearTimeout(this._snoozeTimer);
    this._snoozeTimer = undefined;
    window.removeEventListener(
      NOTIFICATION_PREFERENCES_CHANGED,
      this._onNotificationPreferencesChanged,
    );
    this._stateUnsub?.();
  }

  willUpdate(changed: Map<string, unknown>) {
    if (changed.has('_selection')) this._seatsRefreshError = '';
    // Observe seats only while a machine's pool page is selected; reuse the fleet query when known.
    const machine = this._selection?.kind === 'pool' ? this._selection.machine : undefined;
    this._seatsQuery.setQuery(
      machine
        ? (fleetSeatsQuery(this._fleetSlots) ??
            resourceQuery<ProviderAccountsSnapshotResult>(Methods.PROVIDER_ACCOUNTS_SNAPSHOT, {
              machines: [machine],
            }))
        : undefined,
    );
  }

  updated(changed: Map<string, unknown>) {
    if (changed.has('initialPath') && this.initialPath) {
      const sel = this._parseInitialPath(this.initialPath);
      if (sel) {
        if (
          sel.kind !== 'pool' ||
          this._selection?.kind !== 'pool' ||
          sel.machine !== this._selection.machine
        )
          this.leavePoolEditor();
        this._selection = sel;
      }
    }
  }

  private _parseInitialPath(path: string): ConfigPanelSelection | null {
    const route = parseConfigPanelRoute(path);
    if (!route) return null;
    if (route.flowsState) this._flowsState = route.flowsState;
    if (route.selection.kind === 'project') {
      const tab = route.selection.tab ?? 'config';
      this._projectTab = tab;
      if (tab === 'learnings') void this.loadProjectLearnings(route.selection.name);
    }
    return route.selection;
  }

  private _updateHash() {
    if (!this._selection) return;
    const subpath = formatConfigPanelRoute(this._selection, this._flowsState);
    navigateHash(`#config/${subpath}`, 'replace');
  }

  private _onFlowsStateChange(e: CustomEvent<ConfigPanelFlowsState>) {
    this._flowsState = e.detail;
    this._updateHash();
  }

  private get filteredPools(): PoolConfig[] {
    if (this._filters.machines.length === 0 && this._filters.projects.length === 0)
      return this._pools;
    return this._pools.filter((p) => {
      if (this._filters.machines.length > 0 && !this._filters.machines.includes(p.machine))
        return false;
      if (this._filters.projects.length > 0 && !this._filters.projects.includes(p.project))
        return false;
      return true;
    });
  }

  private slotLifecycle(slotId: string): string {
    return this._fleetSlots.find((s) => s.slot === slotId)?.lifecycle ?? '';
  }

  private get filteredProjects(): ProjectConfig[] {
    if (this._filters.projects.length === 0) return this._projects;
    return this._projects.filter((p) => this._filters.projects.includes(p.name));
  }

  private async _refreshSeats(machine: string) {
    const owner = getResourceWorkspaceKey();
    this._seatsRefreshing = true;
    this._seatsRefreshError = '';
    try {
      // Explicit live probe (~20s). Its source notification refreshes the shared observation.
      await gateway.request<ProviderAccountsSnapshotResult>(
        Methods.PROVIDER_ACCOUNTS_SNAPSHOT,
        { machines: [machine], forceRefresh: true },
        45_000,
      );
    } catch (err) {
      if (owner === getResourceWorkspaceKey())
        this._seatsRefreshError = err instanceof Error ? err.message : String(err);
    } finally {
      this._seatsRefreshing = false;
    }
  }

  private selectPool(machine: string) {
    this.leavePoolEditor();
    this._selection = { kind: 'pool', machine };
    this._poolViewMode = 'structured';
    this._editorDirty = false;
    this._editorError = '';
    this._updateHash();
  }

  private selectProject(name: string) {
    this.leavePoolEditor();
    this._selection = { kind: 'project', name };
    this._projectTab = 'config';
    this._autoRecoveryDraft = null;
    this._autoRecoveryDirty = false;
    this._autoRecoveryError = '';
    this._projectLearningsError = '';
    this._updateHash();
  }

  private selectProjectTab(project: ProjectConfig, tab: ProjectTab) {
    this._projectTab = tab;
    this._selection = {
      kind: 'project',
      name: project.name,
      ...(tab !== 'config' ? { tab } : {}),
    };
    this._updateHash();
    if (tab === 'learnings') void this.loadProjectLearnings(project.name);
  }

  private async loadProjectLearnings(projectName: string, force = false) {
    this._projectQuery.setQuery(
      resourceQuery<ConfigProjectResult>(Methods.CONFIG_PROJECT, { project: projectName }),
    );
    if (force) await this._projectQuery.retry();
  }

  private getSelectedPool(): PoolConfig | undefined {
    if (this._selection?.kind !== 'pool') return undefined;
    return this._pools.find(
      (p) => p.machine === (this._selection as { kind: 'pool'; machine: string }).machine,
    );
  }

  private getSelectedProject(): ProjectConfig | undefined {
    if (this._selection?.kind !== 'project') return undefined;
    return this._projects.find(
      (p) => p.name === (this._selection as { kind: 'project'; name: string }).name,
    );
  }

  private async enterEditor() {
    const pool = this.getSelectedPool();
    if (!pool) return;
    const request = ++this._editorRequest;
    const workspace = getResourceWorkspaceKey();
    this._editorMachine = pool.machine;
    this._editorDirty = false;
    this._editorError = '';
    this._poolRawQuery.setQuery(
      resourceQuery<ConfigPoolRawResult>(Methods.CONFIG_POOL_RAW, { machine: pool.machine }),
    );
    const result = await this._poolRawQuery.retry();
    if (
      request !== this._editorRequest ||
      workspace !== getResourceWorkspaceKey() ||
      this._selection?.kind !== 'pool' ||
      this._selection.machine !== pool.machine
    )
      return;
    if (result.data && this._poolRawQuery.ready) {
      this._poolViewMode = 'editor';
    } else this._editorError = result.error?.message ?? 'Wait for current pool configuration.';
  }

  private leavePoolEditor() {
    this._editorRequest++;
    this._editorMachine = undefined;
    this._poolRawQuery.setQuery(undefined);
    this._poolViewMode = 'structured';
  }

  private onEditorInput(e: Event) {
    const textarea = e.target as HTMLTextAreaElement;
    this._editorContent = textarea.value;
    this._editorDirty = true;
    // Validate JSON
    try {
      JSON.parse(this._editorContent);
      this._editorError = '';
    } catch (err) {
      this._editorError = (err as Error).message;
    }
  }

  private async savePoolJson() {
    if (!this._selection || this._selection.kind !== 'pool' || this._editorError) return;
    this._saving = true;
    const machine = this._selection.machine;
    const workspace = getResourceWorkspaceKey();
    const connection = gateway.connectionEpoch;
    const request = this._editorRequest;
    const current = () =>
      this.isConnected &&
      request === this._editorRequest &&
      workspace === getResourceWorkspaceKey() &&
      connection === gateway.connectionEpoch;
    try {
      this._poolsQuery.requireReady();
      this._poolRawQuery.requireReady();
      const result = (await gateway.request(Methods.CONFIG_POOL_UPDATE, {
        machine,
        content: this._editorContent,
        expectedContent: this._editorBase,
      })) as ConfigPoolUpdateResult;
      if (result.ok && current()) {
        this._editorDirty = false;
        this.leavePoolEditor();
      }
    } catch (err) {
      if (current()) this._editorError = (err as Error).message;
    } finally {
      this._saving = false;
    }
  }

  private draftFromProject(project: ProjectConfig): AutoRecoveryDraft {
    return autoRecoveryDraftFromProject(project);
  }

  private autoRecoveryDraft(project: ProjectConfig): AutoRecoveryDraft {
    if (
      !this._autoRecoveryDraft ||
      this._autoRecoveryDraft.project !== project.name ||
      (!this._autoRecoveryDirty && this._autoRecoverySource !== project)
    ) {
      this._autoRecoveryDraft = this.draftFromProject(project);
      this._autoRecoverySource = project;
      this._autoRecoveryDirty = false;
      this._autoRecoveryError = '';
    }
    return this._autoRecoveryDraft;
  }

  private updateAutoRecoveryDraft(project: ProjectConfig, patch: Partial<AutoRecoveryDraft>) {
    const current = this.autoRecoveryDraft(project);
    this._autoRecoveryDraft = { ...current, ...patch };
    this._autoRecoveryDirty = true;
    this._autoRecoveryError = '';
  }

  private applyAutoRecoveryPreset(project: ProjectConfig, preset: AutoRecoveryPreset) {
    this.updateAutoRecoveryDraft(project, autoRecoveryPresetPatch(preset));
  }

  private autoRecoveryModeLabel(ar: AutoRecoveryDraft): string {
    return autoRecoveryModeLabel(ar);
  }

  private autoRecoveryModeDetail(ar: AutoRecoveryDraft): string {
    return autoRecoveryModeDetail(ar);
  }

  private async saveAutoRecovery(project: ProjectConfig) {
    const draft = this.autoRecoveryDraft(project);
    const workspace = getResourceWorkspaceKey();
    const connection = gateway.connectionEpoch;
    const selection = this._selection;
    const current = () =>
      this.isConnected &&
      workspace === getResourceWorkspaceKey() &&
      connection === gateway.connectionEpoch &&
      selection === this._selection;
    this._autoRecoverySaving = true;
    this._autoRecoveryError = '';
    try {
      this._projectsQuery.requireReady();
      const result = (await gateway.request(Methods.CONFIG_PROJECT_AUTO_RECOVERY_UPDATE, {
        project: project.name,
        autoRecovery: autoRecoveryUpdateFromDraft(draft),
      })) as ConfigProjectAutoRecoveryUpdateResult;
      if (current() && this._autoRecoveryDraft === draft) {
        // A command may acknowledge the editor draft; the collection follows its query only.
        this._autoRecoveryDraft = this.draftFromProject(result.project);
        this._autoRecoverySource = project;
        this._autoRecoveryDirty = false;
      }
    } catch (err) {
      if (current()) this._autoRecoveryError = err instanceof Error ? err.message : String(err);
    } finally {
      this._autoRecoverySaving = false;
    }
  }

  private renderSidebar() {
    return renderConfigSidebar({
      query: this._sidebarQuery,
      pools: this.filteredPools,
      projects: this.filteredProjects,
      selection: this._selection,
      onQuery: (query) => {
        this._sidebarQuery = query;
      },
      onSelectPool: (machine) => this.selectPool(machine),
      onSelectProject: (name) => this.selectProject(name),
      onSelectPage: (kind) => this.selectPage(kind),
    });
  }

  private selectPage(kind: ConfigSidebarPolicyId) {
    this.leavePoolEditor();
    this._selection = { kind };
    this._updateHash();
  }

  private renderPoolStructured(pool: PoolConfig) {
    return html`
      <div class="cp-pool-header">
        <h3>${pool.machine}</h3>
        <button class="cp-action-btn" @click=${() => this.enterEditor()}>Edit JSON</button>
      </div>
      <div class="cp-pool-info">
        <div class="cp-info-row">
          <span class="cp-info-label">Host</span><span class="cp-info-value">${pool.host}</span>
        </div>
        <div class="cp-info-row">
          <span class="cp-info-label">OS</span><span class="cp-info-value">${pool.os}</span>
        </div>
        <div class="cp-info-row">
          <span class="cp-info-label">Platform</span
          ><span class="cp-info-value">${pool.platform}</span>
        </div>
        <div class="cp-info-row">
          <span class="cp-info-label">SSH User</span
          ><span class="cp-info-value">${pool.sshUser}</span>
        </div>
      </div>
      ${this.renderRunnerSeats(pool.machine)}
      <table class="cp-slot-table">
        <thead>
          <tr>
            <th>Slot ID</th>
            <th>Project</th>
            <th>Mode</th>
            <th>Enabled</th>
            <th>Resources</th>
            <th>Overrides</th>
          </tr>
        </thead>
        <tbody>
          ${pool.slots.map(
            (slot) => html`
              <tr>
                <td>
                  <a
                    class="cp-slot-link"
                    @click=${() => {
                      navigateHash(`slot/${slot.id}`);
                    }}
                    >${slot.id}</a
                  >
                </td>
                <td>${slot.project}</td>
                <td>${slot.mode}</td>
                <td>
                  <slot-toggle
                    .configurationReady=${this.configurationCurrent}
                    slotId=${slot.id}
                    .enabled=${slot.enabled !== false}
                    mode=${slot.mode}
                    lifecycle=${this.slotLifecycle(slot.id)}
                  >
                  </slot-toggle>
                </td>
                <td class="cp-resources-cell">
                  ${slot.resources ? Object.keys(slot.resources).join(', ') : '-'}
                </td>
                <td>
                  ${
                    // One editor per workspace, pool and slot: a positional row reused for another
                    // slot would carry an open draft over and save it to the wrong slot.
                    keyed(
                      `${getResourceWorkspaceKey()}\u0000${pool.machine}\u0000${slot.id}`,
                      html`<slot-overrides-editor
                        data-slot-id=${slot.id}
                        slotId=${slot.id}
                        .fixtureOverrides=${slot.fixtureOverrides}
                        .vars=${slot.vars}
                        .configurationReady=${this.configurationCurrent}
                      ></slot-overrides-editor>`,
                    )
                  }
                </td>
              </tr>
            `,
          )}
        </tbody>
      </table>
    `;
  }

  /** Same seat data as the fleet map's Setup modal, in the machine's config page. */
  private renderRunnerSeats(machine: string) {
    const snapshot = this._seatsQuery.state.data;
    const snap = snapshot?.machines.find((row) => row.machine === machine);
    const runners = snap?.runners ?? [];
    const fetching = this._seatsQuery.state.status === 'loading' || this._seatsRefreshing;
    const error = this._seatsRefreshError || this._seatsQuery.state.error?.message;
    return html`
      <div class="cp-pool-info" data-testid="config-runner-seats">
        <div class="cp-info-row">
          <span class="cp-info-label">Runner accounts</span>
          <span class="cp-info-value">
            ${fetching ? 'querying node…' : runners.length ? '' : 'no snapshot'}
            ${snap?.checkedAt && !fetching
              ? html`<span style="opacity:.7"
                  >as of ${new Date(snap.checkedAt).toLocaleTimeString()}</span
                >`
              : nothing}
            <button
              class="cp-action-btn"
              data-testid="config-seats-refresh"
              ?disabled=${fetching || gateway.connectionState !== 'connected'}
              @click=${() => void this._refreshSeats(machine)}
            >
              Refresh
            </button>
          </span>
        </div>
        <div class="cp-info-row">
          <span class="cp-info-label"></span
          ><span class="cp-info-value"
            >Default host configuration; running sessions may use other accounts.</span
          >
        </div>
        ${error && !runners.length
          ? html`<div class="cp-info-row">
              <span class="cp-info-label"></span>
              <span class="cp-info-value">fetch failed: ${error}</span>
            </div>`
          : nothing}
        ${runners.map(
          (r) => html`
            <div class="cp-info-row" data-runner=${r.runner}>
              <span class="cp-info-label">${r.runner}</span>
              <span class="cp-info-value">
                ${renderRunnerAccountInventory(r)} ${renderRunnerQuota(r)}
                ${r.cooling?.length ? ` · cooling: ${r.cooling.length}` : ''}
              </span>
            </div>
          `,
        )}
        <div class="cp-info-row">
          <span class="cp-info-label">Quota and usage</span>
          <a
            class="cp-info-value"
            data-testid="config-subscriptions-link"
            href=${subscriptionsHash(machine)}
            >All windows, pace and usage in Subscriptions →</a
          >
        </div>
        <config-native-profiles-section
          .machine=${machine}
          .fleetSlots=${this._fleetSlots}
        ></config-native-profiles-section>
      </div>
    `;
  }

  private renderPoolEditor() {
    return html`
      <div class="cp-pool-header">
        <h3>Edit Pool JSON</h3>
        <div class="cp-editor-actions">
          ${this._editorDirty ? html`<span class="cp-unsaved">Unsaved changes</span>` : nothing}
          <button
            class="cp-action-btn secondary"
            @click=${() => {
              this.leavePoolEditor();
            }}
          >
            Cancel
          </button>
          <button
            class="cp-action-btn"
            ?disabled=${!this.configurationCurrent ||
            !this._poolRawQuery.ready ||
            !!this._editorError ||
            this._saving ||
            !this._editorDirty}
            @click=${() => this.savePoolJson()}
          >
            ${this._saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>
      ${this._editorError ? html`<div class="cp-editor-error">${this._editorError}</div>` : nothing}
      ${this._poolRawQuery.state.error
        ? html`<div class="cp-editor-error" role="alert">
            ${this._poolRawQuery.state.error.message}<button
              class="cp-action-btn secondary"
              ?disabled=${gateway.connectionState !== 'connected' ||
              !this._poolRawQuery.belongsToWorkspace}
              @click=${() => this._poolRawQuery.retry()}
            >
              Retry pool read
            </button>
          </div>`
        : nothing}
      <textarea
        class="cp-json-editor"
        .value=${this._editorContent}
        @input=${this.onEditorInput}
        spellcheck="false"
      ></textarea>
    `;
  }

  private renderPoolContent(pool: PoolConfig) {
    return this._poolViewMode === 'editor'
      ? this.renderPoolEditor()
      : this.renderPoolStructured(pool);
  }

  private renderProjectContent(project: ProjectConfig) {
    return html`
      <div class="cp-pool-header">
        <h3>${project.name}</h3>
        <div class="tab-group">
          <button
            class="tab-btn ${this._projectTab === 'config' ? 'active' : ''}"
            @click=${() => this.selectProjectTab(project, 'config')}
          >
            Config
          </button>
          <button
            class="tab-btn ${this._projectTab === 'maturity' ? 'active' : ''}"
            @click=${() => this.selectProjectTab(project, 'maturity')}
          >
            Maturity
          </button>
          <button
            class="tab-btn ${this._projectTab === 'templates' ? 'active' : ''}"
            @click=${() => this.selectProjectTab(project, 'templates')}
          >
            Templates
          </button>
          <button
            class="tab-btn ${this._projectTab === 'learnings' ? 'active' : ''}"
            @click=${() => this.selectProjectTab(project, 'learnings')}
          >
            Learnings
          </button>
        </div>
      </div>
      ${this.renderProjectTabContent(project)}
    `;
  }

  private renderProjectTabContent(project: ProjectConfig) {
    if (this._projectTab === 'config') return this.renderProjectConfig(project);
    if (this._projectTab === 'maturity') {
      return html`<farm-integration-maturity project=${project.name}></farm-integration-maturity>`;
    }
    if (this._projectTab === 'templates') {
      return html`<div class="cp-template-container">
        <template-viewer project=${project.name}></template-viewer>
      </div>`;
    }
    return this.renderProjectLearnings(project);
  }

  private renderProjectLearnings(project: ProjectConfig) {
    const learnings = this._projectLearnings.get(project.name);
    if (!learnings && !this._projectLearningsLoading && !this._projectLearningsError) {
      void this.loadProjectLearnings(project.name);
    }
    return html`
      <div class="cp-learnings-card">
        <div class="cp-learnings-head">
          <div>
            <div class="cp-learnings-title">Self-improvement loop</div>
            <div class="cp-learnings-subtitle">
              Accepted retros and template/process improvements from
              <code>${learnings?.relativePath ?? pathForProjectLearnings(project.name)}</code>.
            </div>
          </div>
          <button
            class="cp-action-btn secondary"
            ?disabled=${this._projectLearningsLoading}
            @click=${() => this.loadProjectLearnings(project.name, true)}
          >
            ${this._projectLearningsLoading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
        ${this._projectLearningsError
          ? html`<div class="cp-editor-error">${this._projectLearningsError}</div>`
          : this._projectLearningsLoading && !learnings
            ? html`<div class="cp-empty">Loading learnings...</div>`
            : !learnings?.exists
              ? html`<div class="cp-empty">No project LEARNINGS.md yet.</div>`
              : html`
                  <div class="cp-learnings-meta">
                    ${learnings.sizeBytes ?? 0}
                    bytes${learnings.updatedAt
                      ? ` · updated ${new Date(learnings.updatedAt).toLocaleString()}`
                      : ''}
                  </div>
                  <div class="cp-learnings-body">
                    ${gatewayMediaHtml(renderMarkdown(learnings.content))}
                  </div>
                `}
      </div>
    `;
  }

  private renderProjectConfig(project: ProjectConfig) {
    const ar = this.autoRecoveryDraft(project);
    return html`
      <div class="cp-pool-info">
        ${[
          ['Repo URL', project.repoUrl],
          ['Default Branch', project.defaultBranch],
          ['CI Repo', project.ci.repo],
          ['Jira', project.jira.project],
        ].map(
          ([label, value]) =>
            html`<div class="cp-info-row">
              <span class="cp-info-label">${label}</span
              ><span class="cp-info-value">${value || '-'}</span>
            </div>`,
        )}
      </div>
      <farm-source-settings .project=${project.name}></farm-source-settings>
      ${(project.apps?.length ?? 0) > 0
        ? html`
            <div class="cp-section">
              <div class="cp-section-title">Apps</div>
              <div class="cp-ci-checks">
                ${project.apps!.map((app) => html`<span class="cp-ci-check">${app}</span>`)}
              </div>
            </div>
          `
        : nothing}
      ${Object.keys(project.hooks).length > 0
        ? html`
            <div class="cp-section">
              <div class="cp-section-title">Hooks</div>
              <div class="cp-pool-info">
                ${Object.entries(project.hooks).map(
                  ([key, val]) => html`
                    <div class="cp-info-row">
                      <span class="cp-info-label">${key}</span>
                      <span class="cp-info-value cp-hook-value"
                        >${typeof val === 'string' ? val : JSON.stringify(val)}</span
                      >
                    </div>
                  `,
                )}
              </div>
            </div>
          `
        : nothing}
      ${Object.keys(project.health).length > 0
        ? html`
            <div class="cp-section">
              <div class="cp-section-title">Health Indicators</div>
              <div class="cp-pool-info">
                ${Object.entries(project.health).map(
                  ([key, val]) => html`
                    <div class="cp-info-row">
                      <span class="cp-info-label">${key}</span>
                      <span class="cp-info-value cp-hook-value">${val}</span>
                    </div>
                  `,
                )}
              </div>
            </div>
          `
        : nothing}
      ${(project.ci.watchChecks?.length ?? 0) > 0
        ? html`
            <div class="cp-section">
              <div class="cp-section-title">CI Watch Checks</div>
              <div class="cp-ci-checks">
                ${project.ci.watchChecks.map((c) => html`<span class="cp-ci-check">${c}</span>`)}
              </div>
            </div>
          `
        : nothing}
      <div class="cp-section cp-auto-recovery-section">
        <div class="cp-section-title">Gateway Intelligence Policy</div>
        <div class="cp-auto-card">
          <div class="cp-auto-card-head">
            <div>
              <div class="cp-auto-title">Project auto-recovery permissions</div>
              <div class="cp-auto-subtitle">
                Gateway Intelligence is shared globally; this project policy grants the bounded
                authority to replay eligible failed steps, use LLM refinement, and audit every
                decision.
              </div>
            </div>
            <label class="cp-switch-row">
              <input
                type="checkbox"
                .checked=${ar.enabled}
                @change=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    enabled: (e.target as HTMLInputElement).checked,
                  })}
              />
              Enabled
            </label>
          </div>
          <div class="cp-auto-summary">
            <div class="cp-auto-summary-title">${this.autoRecoveryModeLabel(ar)}</div>
            <div class="cp-auto-summary-detail">${this.autoRecoveryModeDetail(ar)}</div>
          </div>
          <div class="cp-auto-summary">
            <div class="cp-auto-summary-title">
              Backlog auto-dispatch:
              ${project.backlog?.autoDispatch?.enabled ? 'enabled' : 'disabled'}
            </div>
            <div class="cp-auto-summary-detail">
              Ready backlog items still require valid dispatch fields and explicit allowed slots
              before Gateway Intelligence can enqueue them.
            </div>
          </div>
          <div class="cp-preset-row" aria-label="Auto-recovery presets">
            <button
              class="cp-preset-btn"
              @click=${() => this.applyAutoRecoveryPreset(project, 'safe-retry')}
            >
              Safe retry <span>recommended</span>
            </button>
            <button
              class="cp-preset-btn"
              @click=${() => this.applyAutoRecoveryPreset(project, 'llm-assisted')}
            >
              Intelligence assisted <span>bounded LLM</span>
            </button>
            <button
              class="cp-preset-btn muted"
              @click=${() => this.applyAutoRecoveryPreset(project, 'off')}
            >
              Off <span>project disabled</span>
            </button>
          </div>
          <div class="cp-form-grid">
            <label>
              Max attempts per step
              <input
                class="cp-input"
                type="number"
                min="0"
                .value=${String(ar.maxAttempts)}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    maxAttempts: Number((e.target as HTMLInputElement).value),
                  })}
              />
              <span class="cp-field-hint"
                >Per-step cap. 1 means one automatic replay per failed step.</span
              >
            </label>
            <label>
              LLM daily cap (USD)
              <input
                class="cp-input"
                type="number"
                min="0"
                step="0.01"
                .value=${String(ar.llmDailyUsdCap)}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    llmDailyUsdCap: Number((e.target as HTMLInputElement).value),
                  })}
              />
              <span class="cp-field-hint"
                >Project spend guard for Gateway Intelligence LLM refinement.</span
              >
            </label>
            <label class="cp-wide">
              Allowed steps
              <input
                class="cp-input"
                .value=${ar.allowedStepsText}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    allowedStepsText: (e.target as HTMLInputElement).value,
                  })}
              />
              <span class="cp-field-hint"
                >Comma-separated pipeline steps where Gateway Intelligence may auto-replay. Empty
                means no auto-replay steps.</span
              >
            </label>
            <label class="cp-wide">
              Allowed policy buckets
              <input
                class="cp-input"
                .value=${ar.allowedCategoriesText}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    allowedCategoriesText: (e.target as HTMLInputElement).value,
                  })}
              />
              <span class="cp-field-hint"
                >Seed policy buckets: infra, timeout, env-drift, flake.</span
              >
            </label>
            <label class="cp-wide">
              Disabled patterns
              <input
                class="cp-input"
                placeholder="pattern ids, comma-separated"
                .value=${ar.disabledPatternsText}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    disabledPatternsText: (e.target as HTMLInputElement).value,
                  })}
              />
              <span class="cp-field-hint">Optional pattern IDs to suppress for this project.</span>
            </label>
            <label class="cp-switch-row">
              <input
                type="checkbox"
                .checked=${ar.llmEnabled}
                @change=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    llmEnabled: (e.target as HTMLInputElement).checked,
                  })}
              />
              Allow Gateway Intelligence LLM refinement
            </label>
            <label>
              LLM timeout (ms)
              <input
                class="cp-input"
                type="number"
                min="0"
                .value=${String(ar.llmTimeoutMs)}
                @input=${(e: Event) =>
                  this.updateAutoRecoveryDraft(project, {
                    llmTimeoutMs: Number((e.target as HTMLInputElement).value),
                  })}
              />
              <span class="cp-field-hint"
                >How long this project waits for Gateway Intelligence LLM analysis before falling
                back to deterministic handling.</span
              >
            </label>
          </div>
          <div class="cp-auto-actions">
            ${this._autoRecoveryDirty
              ? html`<span class="cp-unsaved">Unsaved auto-recovery changes</span>`
              : nothing}
            ${this._autoRecoveryError
              ? html`<span class="cp-editor-error">${this._autoRecoveryError}</span>`
              : nothing}
            <button
              class="cp-action-btn"
              ?disabled=${!this.configurationCurrent ||
              !this._autoRecoveryDirty ||
              this._autoRecoverySaving}
              @click=${() => this.saveAutoRecovery(project)}
            >
              ${this._autoRecoverySaving ? 'Saving...' : 'Save Auto-Recovery'}
            </button>
          </div>
        </div>
      </div>
      ${Object.keys(project.defaults).length > 0
        ? html`
            <div class="cp-section">
              <div class="cp-section-title">Defaults</div>
              <div class="cp-pool-info">
                ${Object.entries(project.defaults).map(
                  ([key, val]) => html`
                    <div class="cp-info-row">
                      <span class="cp-info-label">${key}</span>
                      <span class="cp-info-value">${val.runner}/${val.model}</span>
                    </div>
                  `,
                )}
              </div>
            </div>
          `
        : nothing}
    `;
  }

  private renderFlowsContent() {
    const { flowType, mode, laneMode, project } = this._flowsState;
    // If global filter has exactly one project, prefer it
    const effectiveProject =
      this._filters.projects.length === 1 ? this._filters.projects[0] : project;
    return html` <div style="height:100%; overflow:hidden">
      <flow-graph
        showSelector
        .flowType=${flowType}
        .mode=${mode}
        .laneMode=${laneMode}
        .project=${effectiveProject}
        @fg-state-change=${this._onFlowsStateChange}
      >
      </flow-graph>
    </div>`;
  }
  private renderSettingsContent() {
    const prefs = this._notificationPrefs;
    return html`
      ${renderSettingsOverview(gateway.isGlobalAdmin)}
      <dispatch-preferences-section></dispatch-preferences-section>
      <external-file-settings-section></external-file-settings-section>
      <div
        class="cp-section"
        data-testid="cc-settings-notifications"
        data-settings-section="notifications"
      >
        <div class="cp-section-title cp-section-title--row">
          <span class="cp-section-label">
            Notifications
            ${renderConfigHelp(
              'cp-tip-help-notifications',
              'notifications',
              'Alerts for runs, sessions, decisions and Co-Pilot replies. Turn on the master switch, then pick which categories alert you.',
            )}
          </span>
          ${this.renderNotificationSnooze()}
        </div>
        <div class="cp-auto-card">
          <div class="cp-auto-card-head" data-setting-id="notifications.enabled">
            <div>
              <div class="cp-auto-title">Enable notifications</div>
              <div class="cp-auto-subtitle">
                Master switch for sound, tray banners, and background browser notifications.
              </div>
            </div>
            ${this.renderNotificationCoreToggle('enabled', prefs.enabled ? 'Enabled' : 'Disabled')}
          </div>
          ${prefs.enabled
            ? nothing
            : html`<p class="cp-next-step" data-testid="cc-notif-next-step">
                Notifications are off. Next step: turn on Enable notifications above to choose
                sound, banners and alert categories.
              </p>`}
          <div class="cp-auto-card-head" data-setting-id="notifications.sound">
            <div>
              <div class="cp-auto-title">Sound</div>
              <div class="cp-auto-subtitle">
                Play a short two-tone alert chime when an enabled notification arrives.
              </div>
            </div>
            ${this.renderNotificationCoreToggle('sound', 'Sound')}
          </div>
          <div class="cp-auto-card-head" data-setting-id="notifications.background">
            <div>
              <div class="cp-auto-title">Background OS notifications</div>
              <div class="cp-auto-subtitle">
                Show browser/OS notifications while Command Center is unfocused.
              </div>
            </div>
            ${this.renderNotificationCoreToggle('backgroundNotifications', 'Background')}
          </div>
          <div class="cp-auto-card-head" data-setting-id="notifications.watchlistOnly">
            <div>
              <div class="cp-auto-title">Watchlist-only focus</div>
              <div class="cp-auto-subtitle">
                Only alert for pinned/watched runs and sessions. Decisions and Co-Pilot replies
                still honor their category switches below.
              </div>
            </div>
            ${this.renderNotificationCoreToggle('watchlistOnly', 'Watchlist only')}
          </div>
          ${this.renderNotificationPermissionRow()}
          <div class="cp-notif-group-label">Alert categories</div>
          ${NOTIFICATION_CATEGORY_DEFINITIONS.map((def) =>
            this.renderNotificationCategoryRow(def.id, def.label, def.description),
          )}
        </div>
      </div>
      <features-settings-section></features-settings-section>
      <quick-asks-config-section></quick-asks-config-section>
    `;
  }

  private renderNotificationSnooze() {
    const prefs = this._notificationPrefs;
    if (!isNotificationSnoozed(prefs))
      return html`<div class="cp-notif-actions">
        <button
          type="button"
          class="cp-btn-sm"
          data-testid="cc-notif-snooze-1h"
          @click=${() => {
            const oneHour =
              NOTIFICATION_SNOOZE_PRESETS.find((p) => p.id === '1h')?.durationMs ?? 60 * 60 * 1000;
            this._notificationPrefs = snoozeNotifications(oneHour);
          }}
        >
          Snooze 1h
        </button>
      </div>`;
    const until =
      prefs.snoozedUntilMs !== null
        ? new Date(prefs.snoozedUntilMs).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })
        : '';
    return html`<div class="cp-notif-actions">
      <span class="cp-notif-pill cp-notif-pill--warn" data-testid="cc-notif-snooze-status">
        Snoozed until ${until}
      </span>
      <button
        type="button"
        class="cp-btn-sm"
        data-testid="cc-notif-resume"
        @click=${() => {
          this._notificationPrefs = clearNotificationSnooze();
        }}
      >
        Resume
      </button>
    </div>`;
  }

  private renderNotificationPermissionRow() {
    const permission = this._notificationPermission;
    const { label, tone } = NOTIFICATION_PERMISSION_META[permission];
    return html`<div class="cp-auto-card-head cp-notif-permission-row">
      <div>
        <div class="cp-auto-title cp-feature-title">
          <span>Browser alerts permission</span>
          <span
            class=${`cp-notif-pill cp-notif-pill--${tone}`}
            data-testid="cc-notif-permission-badge"
          >
            ${label}
          </span>
        </div>
        <div class="cp-auto-subtitle">
          ${this._testNotificationStatus ||
          (permission === 'denied'
            ? 'Notifications are blocked in your browser site settings. Next step: allow notifications for this site there, reload, then send a test alert.'
            : permission === 'default'
              ? 'Next step: enable browser alerts, then send a test alert to confirm delivery.'
              : 'Test sound and desktop notification delivery in this browser.')}
        </div>
      </div>
      <div class="cp-notif-actions">
        ${permission === 'default'
          ? html`
              <button
                type="button"
                class="cp-btn-sm cp-btn-sm--accent"
                data-testid="cc-notif-enable-browser"
                @click=${async () => {
                  const granted = await requestPermission();
                  this._notificationPermission = getNotificationPermissionState();
                  this._testNotificationStatus = granted
                    ? 'Browser alerts enabled.'
                    : 'Browser alert permission was not granted.';
                }}
              >
                Enable browser alerts
              </button>
            `
          : nothing}
        <button
          type="button"
          class="cp-btn-sm"
          data-testid="cc-notif-send-test"
          @click=${async () => {
            const res = await sendTestNotification();
            this._notificationPermission = res.permission;
            this._testNotificationStatus =
              res.delivered === 'os'
                ? 'Test alert sent.'
                : res.delivered === 'sound-only'
                  ? 'Played sound alert (enable browser alerts for OS popups).'
                  : 'Browser Notification API unavailable in this environment.';
          }}
        >
          Send test alert
        </button>
      </div>
    </div>`;
  }

  private renderNotificationCoreToggle(
    key: 'enabled' | 'sound' | 'backgroundNotifications' | 'watchlistOnly',
    label: string,
  ) {
    const disabled = key !== 'enabled' && !this._notificationPrefs.enabled;
    return html`<label class="cp-switch-row ${disabled ? 'is-disabled' : ''}">
      <input
        type="checkbox"
        data-testid=${`cc-notif-toggle-${key}`}
        .checked=${this._notificationPrefs[key]}
        ?disabled=${disabled}
        @change=${(event: Event) => {
          const checked = (event.target as HTMLInputElement).checked;
          this._notificationPrefs = setNotificationPreferences({
            ...this._notificationPrefs,
            [key]: checked,
          });
        }}
      />
      ${label}
    </label>`;
  }

  private renderNotificationCategoryRow(
    category: NotificationCategory,
    label: string,
    description: string,
  ) {
    const checked = this._notificationPrefs.categories[category];
    const disabled = !this._notificationPrefs.enabled;
    return html`
      <div
        class="cp-auto-card-head cp-feature-row ${disabled ? 'is-blocked' : ''}"
        data-testid=${`cc-notif-category-row-${category}`}
      >
        <div>
          <div class="cp-auto-title">${label}</div>
          <div class="cp-auto-subtitle">${description}</div>
        </div>
        <label class="cp-switch-row ${disabled ? 'is-disabled' : ''}">
          <input
            type="checkbox"
            data-testid=${`cc-notif-category-${category}`}
            .checked=${checked}
            ?disabled=${disabled}
            @change=${(event: Event) => {
              const nextChecked = (event.target as HTMLInputElement).checked;
              this._notificationPrefs = setNotificationPreferences({
                ...this._notificationPrefs,
                categories: {
                  ...this._notificationPrefs.categories,
                  [category]: nextChecked,
                },
              });
            }}
          />
          ${checked ? 'On' : 'Off'}
        </label>
      </div>
    `;
  }

  private renderContent() {
    if (!this._selection)
      return this.renderNextStep(
        'Nothing selected yet.',
        'Pick a farm machine or a project in the sidebar, or open your preferences.',
      );

    if (this._selection.kind === 'maturity') {
      return html`<farm-integration-maturity
        .filterProjects=${this._filters.projects}
        @farm-maturity-select-project=${(e: CustomEvent<{ project: string }>) => {
          e.preventDefault();
          this.selectProject(e.detail.project);
        }}
      ></farm-integration-maturity>`;
    }

    if (this._selection.kind === 'llm') return html`<llm-config></llm-config>`;

    if (this._selection.kind === 'settings') return this.renderSettingsContent();

    if (this._selection.kind === 'flows') return this.renderFlowsContent();

    if (this._selection.kind === 'pool') {
      const pool = this.getSelectedPool();
      if (!pool)
        return this.renderNextStep(
          `Machine "${this._selection.machine}" is not in the pool.`,
          'It may have been removed or renamed. Pick another machine under Farm machines in the sidebar.',
          false,
        );
      return this.renderPoolContent(pool);
    }

    const project = this.getSelectedProject();
    if (!project)
      return this.renderNextStep(
        `Project "${this._selection.name}" is not configured.`,
        'It may have been removed or renamed. Pick another project under Projects in the sidebar.',
        false,
      );
    return this.renderProjectContent(project);
  }

  private renderNextStep(title: string, detail: string, offerSettings = true) {
    return html`<div class="cp-empty cp-next-step-card" data-testid="config-next-step">
      <p class="cp-next-step-title">${title}</p>
      <p>${detail}</p>
      ${offerSettings
        ? html`<button
            type="button"
            class="cp-btn-sm cp-btn-sm--accent"
            @click=${() => this.selectPage('settings')}
          >
            Open Settings
          </button>`
        : nothing}
    </div>`;
  }

  private renderSources() {
    return this._selection?.kind !== 'flows'
      ? html`<source-status-panel
          .context=${{
            target:
              this._selection?.kind === 'pool'
                ? { scope: 'node', targetId: this._selection.machine }
                : { scope: 'farm', targetId: 'farm' },
            actions: ['sync', 'pin', 'unpin'],
          }}
        ></source-status-panel>`
      : nothing;
  }

  render() {
    return html`
      ${renderConfigPanelStyles()}
      <style>
        ${SETTING_SPOTLIGHT_CSS}
        ${CONFIG_TIP_CSS}
        ${CONFIG_PANEL_IA_CSS}
      </style>
      ${this._loading ? nothing : this.renderSidebar()}
      <div
        class="cp-content"
        style="${this._selection?.kind === 'flows' ? 'padding:0; overflow:hidden;' : ''}"
      >
        ${this.configurationAge
          ? html`<p data-configuration-stale>${this.configurationAge}</p>`
          : nothing}
        ${this._configurationError
          ? html`<p role="alert">${this._configurationError}</p>`
          : nothing}
        ${this._loading
          ? html`<div class="cp-empty" style=${configPanelLoadingStyle}>Loading config...</div>`
          : this.renderContent()}
        ${this.renderSources()}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'config-panel': ConfigPanel;
  }
}
