import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeProfileInfo,
  type NativeProfileListResult,
  type NativeProfileStatusResult,
} from '@farmslot/protocol';
import {
  nativeObservationQuery,
  nativeProfileReadIssue,
  type ResourceQueryError,
} from '@farmslot/protocol/client-cache';

import '../shared/sleek-select.js';

import { gateway } from '../../gateway-client.js';
import {
  getResourceCache,
  getResourceNativeOwnerId,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { shouldShowAccountProfilePicker } from '../../utils/progressive-disclosure.js';

import { nativeProfilesStyles } from './native-profiles-styles.js';
import { observeNativeResource } from './native-session-observation.js';
import type { NativeSessionApi } from './native-workspace.js';

export interface NativeProfileSelection {
  profile?: NativeProfileInfo;
  ready: boolean;
  executionNodeId: string;
}

function matchesActiveProfile(
  status: NativeProfileStatusResult | undefined,
  profile: NativeProfileInfo | undefined,
): status is NativeProfileStatusResult {
  return (
    !!status &&
    profile?.state === 'active' &&
    status.profile.id === profile.id &&
    status.profile.accountContextId === profile.accountContextId &&
    status.profile.runner === profile.runner &&
    status.profile.state === 'active'
  );
}

@customElement('native-profiles')
export class NativeProfiles extends LitElement {
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  @property() executionNodeId = 'local';
  @property() runner = '';
  @property({ type: Boolean }) runnerOnly = false;
  @property({ type: Number }) refreshVersion = 0;
  @property({ type: Boolean }) disabled = false;
  @property({ type: Boolean }) manageable = false;
  @property({ type: Boolean }) showWhenEmpty = false;
  @state() private profiles: NativeProfileInfo[] = [];
  @state() private selected = '';
  @state() private status?: NativeProfileStatusResult;
  @state() private statusCurrent = false;
  @state() private name = '';
  @state() private directory = '';
  @state() private busy = false;
  @state() private mutating = false;
  @state() private error: string | ResourceQueryError = '';
  private revision = 0;
  private ownerStop?: () => void;
  private listStop?: () => void;
  private statusStop?: () => void;
  private listCurrent = false;
  private selectedContextId = '';
  private selectionTimer?: ReturnType<typeof setTimeout>;

  static styles = nativeProfilesStyles;

  protected updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('executionNodeId') || (this.runnerOnly && changed.has('runner'))) {
      this.selected = '';
      this.selectedContextId = '';
      this.status = undefined;
      void this.refresh();
    } else if (changed.has('refreshVersion')) {
      void this.refresh();
    }
  }
  connectedCallback() {
    super.connectedCallback();
    this.ownerStop = subscribeResourceCache(() => {
      this.revision++;
      this.listCurrent = false;
      this.status = undefined;
      this.selection(undefined, false);
      void this.refresh();
    });
  }
  disconnectedCallback() {
    clearTimeout(this.selectionTimer);
    this.revision++;
    this.listStop?.();
    this.statusStop?.();
    this.ownerStop?.();
    super.disconnectedCallback();
  }
  private selection(profile: NativeProfileInfo | undefined, ready: boolean) {
    this.dispatchEvent(
      new CustomEvent<NativeProfileSelection>('native-profile-change', {
        detail: { profile, ready, executionNodeId: this.executionNodeId },
        bubbles: true,
        composed: true,
      }),
    );
  }
  private async retryProfiles() {
    const owner = getResourceNativeOwnerId();
    const cache = getResourceCache();
    if (!owner || !cache) return;
    const queries = [
      nativeObservationQuery(
        Methods.NATIVE_PROFILE_LIST,
        { executionNodeId: this.executionNodeId },
        owner,
      ),
      ...(this.selected
        ? [
            nativeObservationQuery(
              Methods.NATIVE_PROFILE_STATUS,
              { executionNodeId: this.executionNodeId, profileId: this.selected },
              owner,
            ),
          ]
        : []),
    ];
    await Promise.all(
      queries.filter((query) => cache.read(query).error).map((query) => cache.retry(query)),
    );
  }
  private async refresh() {
    this.listStop?.();
    this.statusStop?.();
    const owner = getResourceNativeOwnerId();
    if (!owner) {
      this.profiles = [];
      this.status = undefined;
      this.selection(undefined, false);
      return;
    }
    const node = this.executionNodeId;
    const query = nativeObservationQuery<NativeProfileListResult>(
      Methods.NATIVE_PROFILE_LIST,
      { executionNodeId: node },
      owner,
    );
    this.listStop = observeNativeResource(query, (state) => {
      if (node !== this.executionNodeId || !this.isConnected) return;
      this.revision++;
      this.statusStop?.();
      this.listCurrent = state.status === 'ready';
      this.profiles = (state.data?.profiles ?? []).filter(
        (profile) => !this.runnerOnly || profile.runner === this.runner,
      );
      const selectedProfile = this.profiles.find((profile) => profile.id === this.selected);
      this.statusCurrent = false;
      if (!matchesActiveProfile(this.status, selectedProfile)) this.status = undefined;
      this.error = state.error ?? '';
      // The node default account needs no profile, so it never waits for this read, only for
      // an add or remove in progress.
      this.selection(selectedProfile, !this.selected && !this.mutating);
      this.busy = state.status === 'loading';
      if (this.listCurrent) void this.choose(this.selected, this.selectedContextId);
    });
  }
  private chooseAfterNavigation(id: string) {
    clearTimeout(this.selectionTimer);
    this.revision++;
    this.selected = id;
    this.selectedContextId = '';
    this.status = undefined;
    this.selection(
      this.profiles.find((profile) => profile.id === id),
      !id,
    );
    if (!id) {
      void this.choose(id);
      return;
    }
    this.busy = true;
    this.selectionTimer = setTimeout(() => void this.choose(id), 150);
  }
  private async choose(id: string, expectedContextId = '') {
    const revision = ++this.revision;
    this.selected = id;
    this.statusCurrent = false;
    this.error = '';
    const profile = this.profiles.find((item) => item.id === id);
    if (!matchesActiveProfile(this.status, profile)) this.status = undefined;
    this.selection(profile, !id && !this.mutating);
    if (!profile) {
      if (id)
        this.error = 'Profile is unavailable. Choose another profile or the node default account.';
      else this.selectedContextId = '';
      this.busy = false;
      return;
    }
    if (expectedContextId && profile.accountContextId !== expectedContextId) {
      this.status = undefined;
      this.error =
        'Profile registration changed. Review its directory before using the updated profile.';
      this.busy = false;
      return;
    }
    this.selectedContextId = profile.accountContextId;
    if (profile.state !== 'active') {
      this.error = 'Profile removal is incomplete. Stop its workers and retry removal.';
      this.busy = false;
      return;
    }
    this.busy = true;
    this.statusStop?.();
    const owner = getResourceNativeOwnerId();
    if (!owner) {
      this.selection(profile, false);
      return;
    }
    const query = nativeObservationQuery<NativeProfileStatusResult>(
      Methods.NATIVE_PROFILE_STATUS,
      { executionNodeId: this.executionNodeId, profileId: id },
      owner,
    );
    this.statusStop = observeNativeResource(query, (state) => {
      if (!this.isConnected || revision !== this.revision) return;
      const status = state.data;
      const matches = matchesActiveProfile(status, profile);
      this.status = matches ? status : undefined;
      this.statusCurrent = state.status === 'ready';
      this.busy = state.status === 'loading';
      this.error =
        state.error ?? (status && !matches ? 'Profile changed. Select it explicitly again.' : '');
      this.selection(
        profile,
        this.listCurrent &&
          this.statusCurrent &&
          matches &&
          status.account.login === 'authenticated',
      );
    });
  }
  /** Reads during an add or remove kept the default account unready; release it once it ends. */
  private defaultReadyAfterMutation() {
    if (!this.selected) this.selection(undefined, Boolean(getResourceNativeOwnerId()));
  }
  private async add() {
    this.mutating = true;
    this.busy = true;
    this.error = '';
    this.selection(
      this.profiles.find((profile) => profile.id === this.selected),
      false,
    );
    const revision = ++this.revision;
    try {
      const result = await this.api.request<{ profile: NativeProfileInfo }>(
        Methods.NATIVE_PROFILE_ADD,
        {
          executionNodeId: this.executionNodeId,
          profileId: this.name.trim(),
          runner: this.runner,
          ...(this.directory.trim() ? { directory: this.directory.trim() } : {}),
        },
      );
      if (!this.isConnected || revision !== this.revision) return;
      this.selected = result.profile.id;
      this.selectedContextId = result.profile.accountContextId;
      this.name = '';
      this.directory = '';
      await this.refresh();
    } catch (error) {
      if (revision === this.revision) {
        await this.choose(this.selected, this.selectedContextId);
        this.error = (error as Error).message;
      }
    } finally {
      this.mutating = false;
      if (revision === this.revision) this.busy = false;
      this.defaultReadyAfterMutation();
    }
  }
  private async removeProfile(profile: NativeProfileInfo) {
    this.mutating = true;
    this.busy = true;
    this.selection(profile, false);
    const revision = ++this.revision;
    try {
      await this.api.request(Methods.NATIVE_PROFILE_REMOVE, {
        executionNodeId: this.executionNodeId,
        profileId: profile.id,
        accountContextId: profile.accountContextId,
      });
      if (!this.isConnected || revision !== this.revision) return;
      this.selected = '';
      this.status = undefined;
      await this.refresh();
    } catch (error) {
      if (revision === this.revision) this.error = (error as Error).message;
    } finally {
      this.mutating = false;
      if (revision === this.revision) this.busy = false;
      this.defaultReadyAfterMutation();
    }
  }
  private manageConfigHref(): string {
    const node = this.executionNodeId.trim();
    return node && node !== 'local' ? `#config/${encodeURIComponent(node)}` : '#config';
  }
  private renderReadFeedback(
    disabled: boolean,
    error: string,
    issue: ReturnType<typeof nativeProfileReadIssue>,
  ) {
    if (!this.error && !issue) return nothing;
    return html`<div class="read-feedback">
      ${this.error
        ? html`<button
            data-testid="native-profile-refresh"
            ?disabled=${disabled}
            @click=${() => void this.retryProfiles()}
          >
            ${issue?.retryLabel ?? 'Retry reading profiles'}
          </button>`
        : nothing}
      ${issue
        ? html`<p
            data-testid="native-profile-read-issue"
            class=${issue.kind === 'blocked' ? 'error' : ''}
            role=${issue.kind === 'blocked' ? 'alert' : 'status'}
            tabindex="0"
          >
            <strong>${issue.title}</strong><br />
            ${issue.detail}
          </p>`
        : error
          ? html`<p class="error" role="alert" tabindex="0">${error}</p>`
          : nothing}
    </div>`;
  }
  private renderProfileStatus() {
    if (!this.status) return nothing;
    return html`<p data-testid="native-profile-status" data-stale=${String(!this.statusCurrent)}>
        ${this.status.account.installed
          ? `${this.status.account.login} · ${this.status.account.mode}`
          : 'Native runner is not installed'}${this.status.account.identity?.email
          ? ` · ${this.status.account.identity.email}`
          : ''}${this.statusCurrent ? '' : ' · last observed'}
      </p>
      <details>
        <summary>
          ${this.statusCurrent ? 'Native login' : 'Last observed login command'} on
          ${this.executionNodeId}
        </summary>
        <p>
          ${this.statusCurrent
            ? 'Use this command on the selected node to sign in.'
            : 'Wait for a current profile status before signing in.'}
          Switching accounts in the same directory keeps this profile and its saved conversations.
          Refresh to check the current login.
        </p>
        <pre data-testid="native-profile-login-command">${this.status.loginCommand}</pre>
      </details>`;
  }
  private renderAddForm(disabled: boolean) {
    return html`<details>
      <summary>Add another account</summary>
      <label
        >Profile name<input
          data-testid="native-profile-name"
          .value=${this.name}
          ?disabled=${disabled}
          @input=${(event: Event) => (this.name = (event.target as HTMLInputElement).value)}
          placeholder="work"
      /></label>
      <label
        >Existing native directory, optional<input
          data-testid="native-profile-directory"
          .value=${this.directory}
          ?disabled=${disabled}
          @input=${(event: Event) => (this.directory = (event.target as HTMLInputElement).value)}
      /></label>
      <button
        data-testid="native-profile-add"
        ?disabled=${disabled || !this.runner || !this.name.trim()}
        @click=${() => void this.add()}
      >
        Add profile
      </button>
    </details>`;
  }
  render() {
    const profile = this.profiles.find((item) => item.id === this.selected);
    const disabled = this.disabled || this.busy;
    const error = typeof this.error === 'string' ? this.error : this.error.message;
    const issue = nativeProfileReadIssue(typeof this.error === 'string' ? undefined : this.error);
    if (
      !this.manageable &&
      !shouldShowAccountProfilePicker({
        profilesCount: this.profiles.length,
        selectedProfileId: this.selected,
        showAccountProfilesPref: this.showWhenEmpty,
        hasActiveProfileError: Boolean(this.error || issue),
      })
    ) {
      return nothing;
    }
    return html`<div class="profiles-root">
      <label
        >Account profile<sleek-select
          block
          mode="modal"
          heading="Account profile"
          description=${`Choose which account profile to run on ${this.executionNodeId}.`}
          ?searchable=${this.profiles.length >= 4}
          data-testid="native-profile"
          .value=${this.selected}
          ?disabled=${this.disabled || this.mutating}
          @change=${(event: Event) =>
            this.chooseAfterNavigation((event.target as HTMLElement & { value: string }).value)}
        >
          <option
            value=""
            data-subtitle="Use the default account configured on this node"
            .selected=${!this.selected}
          >
            Node default account
          </option>
          ${this.selected && !profile
            ? html`<option
                value=${this.selected}
                data-badge="Unavailable"
                data-badge-tone="fail"
                .selected=${true}
                disabled
              >
                ${this.selected} · unavailable
              </option>`
            : nothing}
          ${this.profiles.map(
            (item) =>
              html`<option
                value=${item.id}
                data-subtitle=${item.directory}
                data-badge=${item.state === 'retiring' ? 'Retiring' : item.runner}
                data-badge-tone=${item.state === 'retiring' ? 'warn' : 'accent'}
                .selected=${item.id === this.selected}
              >
                ${item.id} · ${item.runner}${item.state === 'retiring' ? ' · retiring' : ''}
              </option>`,
          )}
        </sleek-select></label
      >
      ${this.manageable && profile
        ? html`<div class="row">
            <button
              data-testid="native-profile-remove"
              ?disabled=${disabled}
              @click=${() => void this.removeProfile(profile)}
            >
              Remove profile and close its sessions
            </button>
          </div>`
        : nothing}
      ${this.renderReadFeedback(disabled, error, issue)}
      ${profile && this.selectedContextId && profile.accountContextId !== this.selectedContextId
        ? html`<p>${profile.directory}</p>
            <button
              data-testid="native-profile-use-updated"
              ?disabled=${disabled}
              @click=${() => this.chooseAfterNavigation(profile.id)}
            >
              Use updated profile
            </button>`
        : nothing}
      ${this.renderProfileStatus()}
      ${this.manageable
        ? this.renderAddForm(disabled)
        : html`<a
            class="manage-profiles-link"
            data-testid="native-profiles-manage-link"
            href=${this.manageConfigHref()}
            >Manage profiles in Config →</a
          >`}
    </div>`;
  }
}
