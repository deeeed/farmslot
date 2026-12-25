import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeProfileInfo,
  type NativeProfileListResult,
  type NativeSessionListResult,
  type NativeSessionSummary,
  type NativeSessionSwitchProfileResult,
  type ProviderRunnerAccountStatus,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { observeNativeResource } from '../chat/native-session-observation.js';

const SWITCHABLE_STATES = new Set<NativeSessionSummary['state']>(['idle', 'closed', 'failed']);

interface ExhaustedRunnerGroup {
  runner: string;
  exhaustedSeats: string[];
  sessions: NativeSessionSummary[];
  targets: Array<{ id: string; label: string; accountContextId?: string }>;
}

function seatIsExhausted(row: ProviderRunnerAccountStatus, label: string, nowMs: number): boolean {
  if (row.cooling?.some((entry) => entry.label === label)) return true;
  const seat = row.seats?.find((entry) => entry.seat?.profile === label);
  const mirror = seat ?? (label === (row.activeLabel ?? 'ambient') ? row.usage : null);
  if (!mirror) return false;
  if (mirror.authHealth === 'expired' || mirror.authHealth === 'signed_out') return true;
  const windows = mirror.windows ?? [];
  if (
    windows.some(
      (w) =>
        w.remainingPercent !== null &&
        w.remainingPercent <= 0 &&
        (!w.resetsAt || Date.parse(w.resetsAt) > nowMs),
    )
  ) {
    return true;
  }
  return (
    mirror.remainingPercent !== null &&
    mirror.remainingPercent <= 0 &&
    (!mirror.resetsAt || Date.parse(mirror.resetsAt) > nowMs)
  );
}

/** Lazy-loaded inside Machine Setup modal so cold-start bundle impact is zero. */
@customElement('machine-setup-bulk-switch')
export class MachineSetupBulkSwitch extends LitElement {
  @property() machine = '';
  @property({ attribute: false }) runners: ProviderRunnerAccountStatus[] = [];
  @property({ type: Boolean }) actionable = true;
  /** Optional preloaded inventory for tests / offline proof. */
  @property({ attribute: false }) fixtureSessions?: readonly NativeSessionSummary[];
  @property({ attribute: false }) fixtureProfiles?: readonly NativeProfileInfo[];
  @state() private sessions: NativeSessionSummary[] = [];
  @state() private profiles: NativeProfileInfo[] = [];
  @state() private selectedTarget: Record<string, string> = {};
  @state() private busyRunner = '';
  @state() private results: Record<string, { ok: number; failed: number; error?: string }> = {};
  private stopSessions?: () => void;
  private stopProfiles?: () => void;

  static styles = css`
    .bulk-box {
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(148, 163, 184, 0.35));
      background: var(--bg-surface, rgba(148, 163, 184, 0.08));
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .bulk-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-secondary, var(--text-muted, #94a3b8));
    }
    .bulk-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--text-primary, inherit);
    }
    .bulk-meta {
      font-size: 11px;
      color: var(--text-secondary, var(--text-muted, #94a3b8));
    }
    select,
    button {
      font: inherit;
      font-size: 12px;
      border-radius: 6px;
      border: 1px solid var(--border, rgba(148, 163, 184, 0.35));
      background: var(--bg-surface, transparent);
      color: var(--text-primary, inherit);
      padding: 4px 8px;
      max-width: 100%;
    }
    button {
      cursor: pointer;
      font-weight: 600;
    }
    button:disabled,
    select:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .bulk-ok {
      font-size: 11px;
      color: var(--status-ok, #16a34a);
    }
    .bulk-err {
      font-size: 11px;
      color: var(--status-fail, #dc2626);
    }
  `;

  disconnectedCallback() {
    this.stopSessions?.();
    this.stopProfiles?.();
    super.disconnectedCallback();
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    if (
      changed.has('machine') ||
      changed.has('runners') ||
      changed.has('fixtureSessions') ||
      changed.has('fixtureProfiles')
    ) {
      this.observeInventory();
    }
  }

  private executionNodeId(): string {
    return this.machine || 'local';
  }

  private hasExhaustedRunner(): boolean {
    const nowMs = Date.now();
    return this.runners.some((row) => {
      const labels = new Set<string>([
        ...(row.seats?.map((s) => s.seat?.profile).filter((v): v is string => Boolean(v)) ?? []),
        row.activeLabel ?? 'ambient',
      ]);
      return [...labels].some((label) => seatIsExhausted(row, label, nowMs));
    });
  }

  private observeInventory() {
    this.stopSessions?.();
    this.stopProfiles?.();
    if (this.fixtureSessions && this.fixtureProfiles) {
      this.sessions = [...this.fixtureSessions];
      this.profiles = [...this.fixtureProfiles];
      return;
    }
    const owner = getResourceNativeOwnerId();
    if (!this.actionable || !owner || !this.hasExhaustedRunner()) {
      this.sessions = [];
      this.profiles = [];
      return;
    }
    const nodeId = this.executionNodeId();
    this.stopSessions = observeNativeResource(
      nativeObservationQuery<NativeSessionListResult>(
        Methods.NATIVE_SESSION_LIST,
        { executionNodeId: nodeId },
        owner,
      ),
      (state) => {
        if (!this.isConnected) return;
        if (state.data?.sessions) this.sessions = state.data.sessions;
      },
    );
    this.stopProfiles = observeNativeResource(
      nativeObservationQuery<NativeProfileListResult>(
        Methods.NATIVE_PROFILE_LIST,
        { executionNodeId: nodeId },
        owner,
      ),
      (state) => {
        if (!this.isConnected) return;
        if (state.data?.profiles) this.profiles = state.data.profiles;
      },
    );
  }

  private computeGroups(): ExhaustedRunnerGroup[] {
    const nowMs = Date.now();
    const groups: ExhaustedRunnerGroup[] = [];
    for (const row of this.runners) {
      const seatLabels = new Set<string>([
        ...(row.seats?.map((s) => s.seat?.profile).filter((v): v is string => Boolean(v)) ?? []),
        row.activeLabel ?? 'ambient',
      ]);
      const exhausted = [...seatLabels].filter((label) => seatIsExhausted(row, label, nowMs));
      if (!exhausted.length) continue;
      const exhaustedSet = new Set(exhausted);
      const eligibleSessions = this.sessions.filter(
        (s) =>
          !s.workerManaged &&
          s.runner === row.runner &&
          SWITCHABLE_STATES.has(s.state) &&
          exhaustedSet.has(s.profileId ?? 'ambient'),
      );
      if (!eligibleSessions.length) continue;
      const healthyProfiles = this.profiles
        .filter(
          (p) =>
            p.state === 'active' && p.runner === row.runner && !seatIsExhausted(row, p.id, nowMs),
        )
        .sort(
          (a, b) =>
            (a.failoverPriority ?? Number.MAX_SAFE_INTEGER) -
            (b.failoverPriority ?? Number.MAX_SAFE_INTEGER),
        );
      const targets: ExhaustedRunnerGroup['targets'] = healthyProfiles.map((p) => ({
        id: p.id,
        label: `${p.id}${p.scope ? ` (${p.scope})` : ''}`,
        accountContextId: p.accountContextId,
      }));
      if (!seatIsExhausted(row, 'ambient', nowMs)) {
        targets.push({ id: '', label: 'Node default (ambient)' });
      }
      if (!targets.length) continue;
      groups.push({
        runner: row.runner,
        exhaustedSeats: exhausted,
        sessions: eligibleSessions,
        targets,
      });
    }
    return groups;
  }

  private async switchAll(group: ExhaustedRunnerGroup) {
    if (this.busyRunner) return;
    const chosenId = this.selectedTarget[group.runner] ?? group.targets[0]!.id;
    const target = group.targets.find((t) => t.id === chosenId) ?? group.targets[0]!;
    this.busyRunner = group.runner;
    let ok = 0;
    let failed = 0;
    let lastError: string | undefined;
    try {
      for (const session of group.sessions) {
        try {
          await gateway.request<NativeSessionSwitchProfileResult>(
            Methods.NATIVE_SESSION_SWITCH_PROFILE,
            {
              sessionId: session.id,
              executionNodeId: session.executionNodeId,
              profileId: target.id || null,
              ...(target.id && target.accountContextId
                ? { accountContextId: target.accountContextId }
                : {}),
            },
          );
          ok += 1;
        } catch (err) {
          failed += 1;
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      this.results = { ...this.results, [group.runner]: { ok, failed, error: lastError } };
      this.observeInventory();
    } finally {
      this.busyRunner = '';
    }
  }

  render() {
    const groups = this.computeGroups();
    if (!groups.length && !Object.keys(this.results).length) return nothing;
    return html`<div class="bulk-box" data-testid="setup-bulk-switch">
      <div class="bulk-title">Bulk failover idle sessions</div>
      ${groups.map((group) => {
        const chosen = this.selectedTarget[group.runner] ?? group.targets[0]!.id;
        const busy = this.busyRunner === group.runner;
        const result = this.results[group.runner];
        return html`<div class="bulk-row" data-runner=${group.runner}>
          <strong>${group.runner}</strong>
          <span class="bulk-meta"
            >${group.sessions.length} idle/failed
            ${group.sessions.length === 1 ? 'session' : 'sessions'} on
            ${group.exhaustedSeats.join(', ')}</span
          >
          <select
            data-testid="setup-bulk-switch-target"
            aria-label="Target backup profile for ${group.runner}"
            .value=${chosen}
            ?disabled=${busy || !this.actionable}
            @change=${(e: Event) => {
              this.selectedTarget = {
                ...this.selectedTarget,
                [group.runner]: (e.target as HTMLSelectElement).value,
              };
            }}
          >
            ${group.targets.map(
              (t) => html`<option value=${t.id} ?selected=${t.id === chosen}>${t.label}</option>`,
            )}
          </select>
          <button
            type="button"
            data-testid="setup-bulk-switch-btn"
            ?disabled=${busy || !this.actionable}
            @click=${() => void this.switchAll(group)}
          >
            ${busy ? 'Switching…' : `Switch ${group.sessions.length}`}
          </button>
          ${result
            ? html`<span class=${result.failed ? 'bulk-err' : 'bulk-ok'} role="status">
                Switched
                ${result.ok}/${result.ok + result.failed}${result.error ? ` · ${result.error}` : ''}
              </span>`
            : nothing}
        </div>`;
      })}
    </div>`;
  }
}
