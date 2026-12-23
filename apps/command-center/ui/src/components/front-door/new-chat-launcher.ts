import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  DEFAULT_STANDALONE_APPROVAL_MODE,
  Methods,
  type NativeSessionCatalogResult,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';
import {
  type NativeLaunchChoice,
  nativeLaunchChoices,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';

import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../resource-cache.js';
import { getState } from '../../state.js';
import { readLaunchMemory, rememberLaunch } from '../../utils/launch-memory.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import type { SleekSelectChangeDetail } from '../shared/sleek-select.js';
import { buildFolderSessionCreateParams } from '../shared/unified-session-launcher-model.js';

import { frontDoorStyles } from './front-door-styles.js';
import { sendToChat } from './lead-delivery.js';
import { requireSameFarm, sameFarm } from './same-farm.js';

const FOLDER_GONE = 'The folder you chose is not available now. Choose another.';

export interface NewChatStarted {
  session: NativeSessionInfo;
  /** Why the opening message did not arrive, when the chat itself started. */
  unsent?: string;
}

/** A chat that started without its opening message. The same words sent again go to it. */
let halfStarted:
  | { farm: string; folder: string; text: string; session: NativeSessionInfo }
  | undefined;

/** Where and with which model a new chat starts; the Command Bar holds its opening message. */
@customElement('new-chat-launcher')
export class NewChatLauncher extends LitElement {
  @property({ type: Boolean }) disabled = false;
  @state() private chosen = '';
  private readonly picker = new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } });
  private readonly catalog = new ResourceQueryController<NativeSessionCatalogResult>(this);

  static styles = [
    frontDoorStyles,
    css`
      :host {
        display: grid;
        gap: 8px;
      }
      .field {
        display: grid;
        gap: 3px;
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    const owner = getResourceNativeOwnerId();
    this.catalog.setQuery(
      owner ? nativeObservationQuery(Methods.NATIVE_SESSION_CATALOG, {}, owner) : undefined,
    );
  }

  /** Folders a chat can start in now. A custom path is typed on the full New Chat page. */
  private get folders(): NativeLaunchChoice[] {
    const { data } = this.catalog.state;
    if (!data) return [];
    const { globalFilters, fleet } = getState();
    return nativeLaunchChoices(data, globalFilters, fleet?.slots ?? []).filter(
      (choice) => !choice.unavailableReason && choice.cwd,
    );
  }

  private get folder(): NativeLaunchChoice | undefined {
    const { folders } = this;
    const recent = readLaunchMemory().recentFolders;
    // A chosen folder that went away is asked for again, never swapped for another node's.
    if (this.chosen) return folders.find((choice) => choice.key === this.chosen);
    return (
      recent.flatMap((entry) =>
        folders.filter(
          (choice) => choice.cwd === entry.path && choice.executionNodeId === entry.nodeId,
        ),
      )[0] ?? folders[0]
    );
  }

  get ready(): boolean {
    return Boolean(this.folder) && !this.disabled;
  }

  async start(text: string): Promise<NewChatStarted> {
    const { folder } = this;
    if (!folder)
      throw new Error(
        this.chosen ? FOLDER_GONE : 'No node can start a chat now. Check Fleet Health.',
      );
    const farm = getResourceWorkspaceKey() ?? '';
    const session = await this.create(farm, folder, text);
    halfStarted = { farm, folder: folder.key, text, session };
    try {
      await sendToChat({ sessionId: session.id, executionNodeId: session.executionNodeId }, text);
    } catch (error) {
      // The chat runs. The caller keeps the text and says what happened to it.
      return { session, unsent: error instanceof Error ? error.message : String(error) };
    }
    halfStarted = undefined;
    return { session };
  }

  private async create(
    farm: string,
    folder: NativeLaunchChoice,
    text: string,
  ): Promise<NativeSessionInfo> {
    if (
      halfStarted?.farm === farm &&
      halfStarted.folder === folder.key &&
      halfStarted.text === text
    )
      return halfStarted.session;
    const current = sameFarm();
    const { runner, model, effort } = this.picker.toSelection();
    const { session } = await gateway.request<{ session: NativeSessionInfo }>(
      Methods.NATIVE_SESSION_CREATE,
      buildFolderSessionCreateParams({
        executionNodeId: folder.executionNodeId,
        cwd: folder.cwd,
        runner,
        model: model ?? undefined,
        effort: effort ?? undefined,
        approvalMode: DEFAULT_STANDALONE_APPROVAL_MODE,
      }),
      { timeout: null },
    );
    requireSameFarm(current);
    void rememberLaunch(folder.executionNodeId, folder.cwd);
    return session;
  }

  override render() {
    const { folder, folders } = this;
    const { error, status } = this.catalog.state;
    if (!folders.length)
      return html`<p class=${error ? 'error' : 'muted'}>
        ${error?.message ??
        (status === 'loading'
          ? 'Reading where a chat can start…'
          : 'No node can start a chat now.')}
      </p>`;
    return html`<div class="field">
        <span class="muted">Repo and node</span>
        <sleek-select
          block
          compact
          searchable
          mode="popover"
          aria-label="Repo and node"
          heading="Repo and node"
          data-testid="new-chat-folder"
          .options=${folders.map((choice) => ({
            value: choice.key,
            label: choice.label,
            subtitle: `${choice.executionNodeId} · ${choice.cwd}`,
          }))}
          .value=${folder?.key ?? ''}
          ?disabled=${this.disabled}
          @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
            this.chosen = event.detail.value;
          }}
        ></sleek-select>
        ${folder ? nothing : html`<p class="error" role="alert">${FOLDER_GONE}</p>`}
      </div>
      <review-dispatch-picker
        .viewModel=${this.picker}
        .review=${false}
        ?disabled=${this.disabled}
        compact
      ></review-dispatch-picker>
      <a href="#sessions?view=new&transport=native">More options</a>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'new-chat-launcher': NewChatLauncher;
  }
}
