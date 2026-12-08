import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import type { NativeProfileReference, NativeSessionCatalogResult } from '@farmslot/protocol';

import '../chat/native-profiles.js';

import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import {
  eligibleDispatchProfileNodes,
  shouldShowWorkerNodePicker,
} from '../../utils/progressive-disclosure.js';
import {
  ACCOUNT_PROFILES_PREF_CHANGED,
  ACCOUNT_PROFILES_PREF_KEY,
  readShowAccountProfiles,
  resolveDispatchPreferenceScope,
} from '../../utils/ui-preferences-storage.js';
import type { NativeProfileSelection } from '../chat/native-profiles.js';

import {
  dispatchNativeProfileKey,
  type DispatchNativeProfileSelection,
  nativeContextNode,
} from './dispatch-native-profile-model.js';

/** Reuses native configuration management; dispatch only adds node/slot affinity. */
@customElement('dispatch-native-profiles')
export class DispatchNativeProfiles extends LitElement {
  @property({ attribute: false }) catalog?: NativeSessionCatalogResult;
  @property() slotId = '';
  @property() project = '';
  @property() runner = '';
  @property({ type: Number }) refreshVersion = 0;
  @property({ type: Boolean }) disabled = false;
  @state() private chosenNode = '';
  @state() private showAccountProfiles = false;
  private profile?: NativeProfileReference;
  private ready = false;
  private pickerKey = '';
  private unsubResource?: () => void;

  static styles = css`
    :host {
      display: block;
      margin: 0;
      font: inherit;
    }
    .node-picker-group {
      margin: 10px 0;
    }
    label {
      display: grid;
      gap: 6px;
    }
    select {
      color: inherit;
      background: #171720;
      border: 1px solid #353545;
      border-radius: 4px;
      padding: 7px;
      font: inherit;
    }
    p {
      font-size: 12px;
    }
    .profile-alert,
    .profile-note {
      margin: 8px 0;
    }
  `;

  private syncAccountProfilesPref() {
    const scopeKey = resolveDispatchPreferenceScope(
      getResourceNativeOwnerId(),
      getResourceWorkspaceKey(),
    );
    this.showAccountProfiles = readShowAccountProfiles(scopeKey);
  }
  private readonly onAccountProfilesPrefChanged = () => {
    this.syncAccountProfilesPref();
  };
  private readonly onStoragePrefChanged = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(ACCOUNT_PROFILES_PREF_KEY)) {
      this.syncAccountProfilesPref();
    }
  };

  override connectedCallback() {
    super.connectedCallback();
    this.syncAccountProfilesPref();
    this.unsubResource = subscribeResourceCache(() => this.syncAccountProfilesPref());
    if (typeof window !== 'undefined') {
      window.addEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this.onAccountProfilesPrefChanged);
      window.addEventListener('storage', this.onStoragePrefChanged);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubResource?.();
    this.unsubResource = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this.onAccountProfilesPrefChanged);
      window.removeEventListener('storage', this.onStoragePrefChanged);
    }
  }

  private slotContext() {
    return this.catalog?.contexts.find((context) => context.slotId === this.slotId);
  }
  private eligibleNodes(): string[] {
    return eligibleDispatchProfileNodes(this.catalog, this.project);
  }
  private node(): string {
    if (this.slotId) {
      const context = this.slotContext();
      return context ? nativeContextNode(context) : '';
    }
    const eligible = this.eligibleNodes();
    return this.chosenNode || (eligible.length === 1 ? eligible[0] : '');
  }
  private publishedExecutionNodeId(): string | undefined {
    const node = this.node();
    if (!node) return undefined;
    if (this.slotId || this.chosenNode || this.profile) return node;
    return undefined;
  }
  private supportsProfiles(): boolean {
    if (this.slotId) return this.slotContext()?.supportsProfiles === true;
    const node = this.node();
    if (!node) return false;
    return (
      this.catalog?.contexts.some(
        (context) =>
          nativeContextNode(context) === node &&
          context.supportsProfiles &&
          (!this.project || context.project === this.project),
      ) === true
    );
  }
  private publish() {
    this.dispatchEvent(
      new CustomEvent<DispatchNativeProfileSelection>('dispatch-native-profile-change', {
        detail: {
          key: dispatchNativeProfileKey(this),
          executionNodeId: this.publishedExecutionNodeId(),
          profile: this.profile,
          ready: this.ready && !this.disabled,
        },
        bubbles: true,
        composed: true,
      }),
    );
  }
  protected updated(changed: Map<PropertyKey, unknown>) {
    const key = JSON.stringify([this.node(), this.runner]);
    if (key !== this.pickerKey) {
      this.pickerKey = key;
      const explicitChange =
        changed.has('runner') || changed.has('slotId') || changed.has('chosenNode');
      if (explicitChange || !this.profile) {
        // The node default account needs no profile read.
        this.profile = undefined;
        this.ready = true;
      } else {
        // Catalog loss must not silently turn an explicit profile into a default-account run.
        this.ready = false;
      }
    }
    if (changed.has('refreshVersion') && this.profile) this.ready = false;
    if (this.profile && !this.supportsProfiles()) this.ready = false;
    this.publish();
  }
  private renderWorkerNodePicker(eligibleNodes: readonly string[], pickerValue: string) {
    return html`<div class="node-picker-group">
      <label
        >Worker node
        <select
          data-testid="dispatch-native-node"
          .value=${pickerValue}
          ?disabled=${this.disabled || !!this.slotId}
          @change=${(event: Event) => {
            this.chosenNode = (event.target as HTMLSelectElement).value;
            this.profile = undefined;
            this.ready = true;
            this.publish();
          }}
        >
          <option value="" .selected=${!pickerValue}>Any eligible node · default account</option>
          ${pickerValue && !eligibleNodes.includes(pickerValue)
            ? html`<option value=${pickerValue} selected>
                ${pickerValue} · profiles unavailable
              </option>`
            : nothing}
          ${eligibleNodes.map(
            (id) => html`<option value=${id} .selected=${id === pickerValue}>${id}</option>`,
          )}
        </select>
      </label>
      ${this.slotId
        ? html`<p>
            The selected slot sets the worker node. Choose automatic slot selection to use another
            node.
          </p>`
        : this.chosenNode
          ? html`<p>Automatic selection uses eligible slots on ${this.chosenNode}.</p>`
          : nothing}
    </div>`;
  }
  render() {
    const node = this.node();
    const eligibleNodes = this.eligibleNodes();
    const supports = this.supportsProfiles();
    const hasProfileError = Boolean(this.profile && !supports);
    const showWorkerNodePicker = shouldShowWorkerNodePicker({
      eligibleNodes,
      slotId: this.slotId,
      chosenNode: this.chosenNode,
      hasProfileError,
    });
    const pickerValue = this.slotId ? node : this.chosenNode;
    const showUnavailableNote =
      !supports &&
      Boolean(node) &&
      (showWorkerNodePicker || this.showAccountProfiles || hasProfileError);
    return html`
      ${showWorkerNodePicker ? this.renderWorkerNodePicker(eligibleNodes, pickerValue) : nothing}
      ${hasProfileError
        ? html`<p class="profile-alert" role="alert">
            The selected profile is unavailable. Reconnect or choose another worker node.
          </p>`
        : nothing}
      ${supports
        ? keyed(
            JSON.stringify([node, this.runner]),
            html`<native-profiles
              .executionNodeId=${node}
              .runner=${this.runner}
              .runnerOnly=${true}
              .refreshVersion=${this.refreshVersion}
              .disabled=${this.disabled}
              .manageable=${false}
              .showWhenEmpty=${this.showAccountProfiles}
              @native-profile-change=${(event: CustomEvent<NativeProfileSelection>) => {
                const selected = event.detail;
                if (
                  selected.executionNodeId !== this.node() ||
                  (selected.profile && selected.profile.runner !== this.runner)
                )
                  return;
                if (selected.profile)
                  this.profile = {
                    executionNodeId: selected.executionNodeId,
                    runner: selected.profile.runner,
                    profileId: selected.profile.id,
                    accountContextId: selected.profile.accountContextId,
                  };
                else if (selected.ready) this.profile = undefined;
                this.ready = selected.ready;
                this.publish();
              }}
            ></native-profiles>`,
          )
        : showUnavailableNote
          ? html`<p class="profile-note">
              Named profiles are unavailable on this node. Its default account remains available.
            </p>`
          : nothing}
    `;
  }
}
