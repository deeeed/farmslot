import { html, nothing, type ReactiveController, type ReactiveControllerHost } from 'lit';

import {
  type ConfigGitHubAccountsResult,
  isAdoptedPRList,
  MAX_ADOPTED_PRS,
  Methods,
  type MineScope,
  type PRRef,
  withAdoption,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  operatorPrefs,
  operatorPrefsSyncError,
  readOperatorPrefs,
  saveOperatorPrefs,
  subscribeOperatorPrefs,
} from '../../utils/operator-prefs.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  browserAdopted,
  forgetBrowserAdopted,
  loadMineScope,
  mineScopeKey,
  normalizeLogins,
  parseLoginList,
  type SavedMineScope,
  saveMineScope,
} from './pr-scope-mine.js';

/** Owns what "Mine" means on the PRs page for whoever is signed in, and its editor. */
export class MineScopeController implements ReactiveController {
  editing = false;
  private notice = '';
  private draft = '';
  private key = mineScopeKey();
  private saved: SavedMineScope | null = loadMineScope(this.key);
  /** The last identity this page saw, kept through a brief disconnect. */
  private identity?: { login?: string; viewer: NonNullable<MineScope['viewer']> };
  private handingOver = false;
  private stops: Array<() => void> = [];
  private readonly accounts: ResourceQueryController<ConfigGitHubAccountsResult>;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
    this.accounts = new ResourceQueryController<ConfigGitHubAccountsResult>(host, (state) =>
      this.prefill(state),
    );
  }

  hostConnected(): void {
    this.stops = [
      subscribeOperatorPrefs(() => this.refresh()),
      gateway.onConnectionChange(() => this.refresh()),
    ];
    this.refresh();
  }

  hostDisconnected(): void {
    for (const stop of this.stops) stop();
  }

  get scope(): MineScope {
    const { login, viewer } = this.identity ?? {};
    return {
      logins: normalizeLogins([...(login ? [login] : []), ...(this.saved?.logins ?? [])]),
      includeRunOwned: this.saved?.includeRunOwned ?? true,
      adopted: this.adopted(),
      ...(viewer ? { viewer } : {}),
    };
  }

  toggleEditor(): void {
    this.draft = (this.saved?.logins ?? []).join(', ');
    this.editing = !this.editing;
    this.host.requestUpdate();
  }

  async setAdopted(key: PRRef, adopted: boolean): Promise<void> {
    try {
      await this.saveAdopted(withAdoption(this.adopted(), key, adopted));
      this.notice = '';
    } catch (error) {
      this.fail(error);
    }
    this.host.requestUpdate();
  }

  private adopted(): string[] {
    const kept = readOperatorPrefs()['pr.mine.adopted'];
    const local = browserAdopted().filter((item) => !kept.includes(item));
    return [...local, ...kept];
  }

  private async saveAdopted(adopted: string[]): Promise<void> {
    const list = adopted.slice(-MAX_ADOPTED_PRS).filter((item) => isAdoptedPRList([item]));
    await saveOperatorPrefs({ 'pr.mine.adopted': list });
    forgetBrowserAdopted();
  }

  private fail(error: unknown): void {
    this.notice = `Could not save the PRs you took over: ${error instanceof Error ? error.message : String(error)}`;
    this.editing = true;
  }

  private refresh(): void {
    const connection = gateway.authenticatedConnection;
    const principal = gateway.authenticatedPrincipal;
    if (connection && principal) {
      const github = connection.capabilities.githubSignIn !== undefined;
      this.identity = github
        ? {
            login: principal.github?.login,
            viewer: { principalId: principal.id, generation: principal.generation ?? 0 },
          }
        : undefined;
      const key = mineScopeKey(github ? (getResourceWorkspaceKey() ?? principal.id) : undefined);
      if (key !== this.key) {
        this.key = key;
        this.saved = loadMineScope(key);
        this.editing = false;
        this.notice = '';
      }
      // Only a gateway that cannot name its viewers has to guess from its own accounts.
      this.accounts.setQuery(
        github || this.saved
          ? undefined
          : resourceQuery<ConfigGitHubAccountsResult>(Methods.CONFIG_GITHUB_ACCOUNTS),
      );
      void this.handOver();
    }
    this.host.requestUpdate();
  }

  /** Moves the taken-over PRs of this browser to the signed-in person's preferences, once. */
  private async handOver(): Promise<void> {
    if (this.handingOver || browserAdopted().length === 0) return;
    this.handingOver = true;
    try {
      await operatorPrefs.sync();
      // Without the gateway's list a save would replace what other devices added.
      if (!operatorPrefsSyncError()) await this.saveAdopted(this.adopted());
    } catch (error) {
      this.fail(error);
    } finally {
      this.handingOver = false;
      this.host.requestUpdate();
    }
  }

  /**
   * First visit on this browser: seed "Mine" with the gateway's verified
   * GitHub logins so the default view is useful before anyone edits it.
   */
  private prefill(state: ResourceQueryState<ConfigGitHubAccountsResult>): void {
    if (this.saved || this.identity) return this.accounts.setQuery(undefined);
    // Operators cannot read configured accounts (admin-only method), and an
    // unverified inventory is not an empty one. Say so where the scope is
    // edited instead of silently narrowing "Mine" to run-created PRs.
    const failure =
      state.error?.message ??
      (state.sourceObservation?.observedAt === undefined ? state.data?.error : undefined);
    if (failure) {
      this.notice = `Could not read the gateway's configured GitHub accounts (${failure}); add your logins here.`;
      this.saved = { logins: [], includeRunOwned: true };
    } else if (state.data) {
      // Persist so later loads are deterministic and skip the read.
      this.save({
        logins: normalizeLogins(state.data.accounts.map((account) => account.login)),
        includeRunOwned: true,
      });
    } else return;
    this.accounts.setQuery(undefined);
  }

  private save(scope: SavedMineScope): void {
    saveMineScope(this.key, scope);
    this.saved = scope;
  }

  private submit(event: Event): void {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const runOwned = event.currentTarget.querySelector<HTMLInputElement>('input[name=runOwned]');
    this.save({
      logins: parseLoginList(this.draft),
      includeRunOwned: runOwned?.checked === true,
    });
    this.notice = '';
    this.editing = false;
    this.host.requestUpdate();
  }

  renderEditor() {
    if (!this.editing) return nothing;
    const { login, viewer } = this.identity ?? {};
    return html`<form
      class="mine-editor"
      data-testid="pr-mine-editor"
      @submit=${(event: Event) => this.submit(event)}
    >
      ${this.notice
        ? html`<span class="mine-editor-notice" data-testid="pr-mine-notice">${this.notice}</span>`
        : nothing}
      ${viewer
        ? html`<span data-testid="pr-mine-account"
            >${login
              ? `Your PRs as @${login}`
              : 'Link your GitHub account in the account menu to see your PRs here'}</span
          >`
        : nothing}
      <label
        >${viewer ? 'Other GitHub logins of yours' : 'GitHub logins that count as mine'}
        <input
          name="logins"
          data-testid="pr-mine-logins"
          .value=${this.draft}
          placeholder="login, login"
          @input=${(event: Event) => {
            if (event.target instanceof HTMLInputElement) this.draft = event.target.value;
          }}
        />
      </label>
      <label
        ><input type="checkbox" name="runOwned" .checked=${this.saved?.includeRunOwned ?? true} />
        ${viewer
          ? 'Include PRs your runs created and PRs you requested work on'
          : 'Include PRs a farmslot run created (not PRs a run only worked on)'}</label
      >
      <span class="mine-editor-actions">
        <button type="submit" data-testid="pr-mine-save">Save</button>
        <button type="button" @click=${() => this.toggleEditor()}>Cancel</button>
      </span>
    </form>`;
  }
}
