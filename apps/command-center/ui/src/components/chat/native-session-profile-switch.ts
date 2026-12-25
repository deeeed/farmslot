import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeProfileInfo,
  type NativeProfileListResult,
  type NativeSessionInfo,
  type NativeSessionSwitchProfileResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import '../shared/sleek-select.js';

import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId, subscribeResourceCache } from '../../resource-cache.js';
import type { SleekSelectChangeDetail } from '../shared/sleek-select.js';

import { observeNativeResource } from './native-session-observation.js';
import type { NativeSessionApi } from './native-workspace.js';

const SWITCHABLE_STATES = new Set<NativeSessionInfo['state']>(['idle', 'closed', 'failed']);

@customElement('native-session-profile-switch')
export class NativeSessionProfileSwitch extends LitElement {
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ type: Boolean }) disabled = false;
  /** Optional pre-populated profiles (used by tests / fixture mode). */
  @property({ attribute: false }) fixtureProfiles?: readonly NativeProfileInfo[];
  @state() private profiles: NativeProfileInfo[] = [];
  @state() private targetId = '';
  @state() private switching = false;
  @state() private feedback = '';
  @state() private error = '';
  private ownerStop?: () => void;
  private listStop?: () => void;

  static styles = css`
    :host {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      max-width: 100%;
    }
    .lbl {
      font-size: 11px;
      color: var(--text-secondary, var(--text-muted, #94a3b8));
    }
    button {
      font: inherit;
      font-size: 12px;
      line-height: 1.3;
      border-radius: 6px;
      border: 1px solid var(--border, rgba(148, 163, 184, 0.35));
      background: var(--bg-surface, var(--surface-2, transparent));
      color: var(--text-primary, inherit);
      padding: 3px 8px;
      max-width: 100%;
      cursor: pointer;
      font-weight: 600;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .ok {
      font-size: 11px;
      color: var(--status-ok, #16a34a);
    }
    .err {
      font-size: 11px;
      color: var(--status-fail, #dc2626);
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.ownerStop = subscribeResourceCache(() => this.observeProfiles());
    this.observeProfiles();
  }

  disconnectedCallback() {
    this.listStop?.();
    this.ownerStop?.();
    super.disconnectedCallback();
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('session') || changed.has('fixtureProfiles')) {
      const current = this.session?.profileId ?? '';
      if (changed.has('session')) {
        this.targetId = current;
      }
      this.observeProfiles();
    }
  }

  private observeProfiles() {
    this.listStop?.();
    const session = this.session;
    if (!session) {
      this.profiles = [];
      return;
    }
    if (this.fixtureProfiles) {
      this.profiles = this.fixtureProfiles.filter(
        (profile) => profile.state === 'active' && profile.runner === session.runner,
      );
      return;
    }
    const owner = getResourceNativeOwnerId();
    if (!owner) {
      this.profiles = [];
      return;
    }
    const node = session.executionNodeId;
    const query = nativeObservationQuery<NativeProfileListResult>(
      Methods.NATIVE_PROFILE_LIST,
      { executionNodeId: node },
      owner,
    );
    this.listStop = observeNativeResource(query, (result) => {
      if (!this.isConnected || this.session?.executionNodeId !== node) return;
      this.profiles = (result.data?.profiles ?? []).filter(
        (profile) => profile.state === 'active' && profile.runner === session.runner,
      );
    });
  }

  private async applySwitch() {
    const session = this.session;
    if (!session || this.switching) return;
    const currentId = session.profileId ?? '';
    if (this.targetId === currentId) return;
    const target = this.targetId ? this.profiles.find((p) => p.id === this.targetId) : undefined;
    if (this.targetId && !target) {
      this.error = 'Selected profile is unavailable';
      return;
    }
    this.switching = true;
    this.error = '';
    this.feedback = '';
    try {
      const result = await this.api.request<NativeSessionSwitchProfileResult>(
        Methods.NATIVE_SESSION_SWITCH_PROFILE,
        {
          sessionId: session.id,
          executionNodeId: session.executionNodeId,
          profileId: target ? target.id : null,
          ...(target ? { accountContextId: target.accountContextId } : {}),
        },
      );
      this.feedback = `Switched to ${result.session.profileId ?? 'default'}`;
      this.dispatchEvent(
        new CustomEvent<NativeSessionSwitchProfileResult>('native-session-profile-switched', {
          detail: result,
          bubbles: true,
          composed: true,
        }),
      );
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.switching = false;
    }
  }

  render() {
    const session = this.session;
    if (!session || session.workerManaged) return nothing;
    if (!this.profiles.length && !session.profileId) return nothing;
    const currentId = session.profileId ?? '';
    const betweenTurns = SWITCHABLE_STATES.has(session.state);
    const blocked = this.disabled || this.switching || !betweenTurns;
    const changed = this.targetId !== currentId;
    const options = [
      { value: '', label: 'Node default' },
      ...this.profiles.map((p) => ({
        value: p.id,
        label: p.scope ? `${p.id} (${p.scope})` : p.id,
      })),
    ];
    return html`<span class="lbl" data-testid="session-profile-switch">Account</span>
      <sleek-select
        compact
        mode="popover"
        heading="Switch account profile"
        data-testid="session-profile-switch-select"
        aria-label="Switch account profile"
        title=${betweenTurns
          ? 'Select account profile for next turn'
          : 'Wait for turn to finish before switching'}
        .value=${this.targetId}
        .options=${options}
        ?disabled=${blocked}
        @sleek-select-change=${(e: CustomEvent<SleekSelectChangeDetail>) => {
          this.targetId = e.detail?.value ?? '';
          this.feedback = '';
          this.error = '';
        }}
      ></sleek-select>
      <button
        type="button"
        data-testid="session-profile-switch-btn"
        ?disabled=${blocked || !changed}
        @click=${() => void this.applySwitch()}
      >
        ${this.switching ? 'Switching…' : 'Switch'}
      </button>
      ${this.feedback ? html`<span class="ok" role="status">${this.feedback}</span>` : nothing}
      ${this.error ? html`<span class="err" role="alert">${this.error}</span>` : nothing}`;
  }
}
