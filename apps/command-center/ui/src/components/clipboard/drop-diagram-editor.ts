import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';

import {
  type DropItem,
  type DropListResult,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSendResult,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { MAX_PREVIEW_BYTES, readVerifiedArtifactPreview } from '../../artifact-response.js';
import { gateway } from '../../gateway-client.js';
import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../../resource-cache.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { drawMermaid } from '../chat/mermaid-diagram.js';
import { loadDropArtifactGrant } from '../shared/gateway-media-src.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  type DropNoteTarget,
  dropNoteTargetKey,
  dropNoteTargets,
} from './drop-annotations-model.js';
import { DropDiagramController, type DropDiagramDeps } from './drop-diagram-controller.js';
import { mayHaveDiagrams } from './drop-diagram-model.js';
import { dropDiagramStyles, dropToolStyles } from './drop-diagram-styles.js';

const dropsQuery = resourceQuery<DropListResult>(Methods.DROP_LIST, {});

const deps: Omit<DropDiagramDeps, 'current'> = {
  read: async (drop, signal) => {
    const sha256 = drop.artifact?.sha256;
    if (!sha256) throw new Error('This drop has no file.');
    // An image, or a file too large to read, took the diagrams' place: there are none now.
    if (!mayHaveDiagrams(drop, MAX_PREVIEW_BYTES)) return '';
    const grant = await loadDropArtifactGrant(drop, signal);
    const bytes = await readVerifiedArtifactPreview(grant.contentUrl, sha256, signal);
    // Strict, with any byte order mark kept: a patch must match the stored bytes.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  },
  draw: drawMermaid,
  send: (params) => gateway.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, params),
  owner: () => getResourceWorkspaceKey() ?? '',
};

/**
 * Edits the Mermaid diagrams of an HTML or Markdown drop as text, with a live preview. The result
 * goes to a chat session as a proposed patch; the drop itself is never written from here.
 * Fires `drop-diagram-empty` once a drop turns out to have no diagram, nor a draft of an old one.
 */
@customElement('drop-diagram-editor')
export class DropDiagramEditor extends LitElement {
  static override styles = [dropToolStyles, dropDiagramStyles];

  @property({ attribute: false }) drop?: DropItem;
  /**
   * The session the preview's notes go to, proposed first; without one, the drop's live author.
   * Null proposes none: the reader has to choose.
   */
  @property({ attribute: false }) defaultTarget?: DropNoteTarget | null;
  @state() private targetKey = '';
  @state() private copied = '';

  private readonly drops = new ResourceQueryController<DropListResult>(this);
  private readonly editor = new DropDiagramController(this, {
    ...deps,
    current: async (dropId) => {
      const { drops } = await this.drops.requireFresh();
      return drops.find((drop) => drop.id === dropId)?.artifact;
    },
  });
  private readonly sessions = new ResourceQueryController<NativeSessionListResult>(this);

  override connectedCallback(): void {
    super.connectedCallback();
    this.drops.setQuery(dropsQuery);
    const owner = getResourceNativeOwnerId();
    this.sessions.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
    this.requestUpdate();
  }

  protected override willUpdate(): void {
    if (this.drop) this.editor.open(this.drop);
  }

  protected override updated(): void {
    if (this.drop && this.editor.status === 'ready' && !this.editor.draft)
      this.dispatchEvent(new CustomEvent('drop-diagram-empty'));
  }

  private get targets() {
    return dropNoteTargets(
      this.sessions.state.data?.sessions ?? [],
      this.drop?.source,
      this.defaultTarget ?? undefined,
    );
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) this.editor.redo();
    else this.editor.undo();
  };

  private async copyDraft(): Promise<void> {
    try {
      await copyTextToClipboard(this.editor.draft?.value ?? '');
      this.copied = 'Copied';
    } catch (error) {
      this.copied = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private renderBar() {
    const { editor } = this;
    const { draft } = editor;
    // A block the new revision no longer has stays listed while its draft is open.
    const blocks =
      draft && !editor.blocks.some((block) => block.id === draft.block.id)
        ? [draft.block, ...editor.blocks]
        : editor.blocks;
    return html`<div class="bar">
      <select
        class="grow"
        aria-label="Diagram"
        data-testid="drop-diagram-block"
        ?disabled=${editor.sending || editor.status !== 'ready'}
        .value=${live(draft?.block.id ?? '')}
        @change=${(event: Event) => editor.select((event.target as HTMLSelectElement).value)}
      >
        ${blocks.map(
          (block, index) =>
            html`<option value=${block.id} ?selected=${block.id === draft?.block.id}>
              Diagram ${index + 1}, line ${block.line}
            </option>`,
        )}
      </select>
      <button
        type="button"
        data-testid="drop-diagram-undo"
        ?disabled=${!editor.editable || !draft?.canUndo}
        @click=${() => editor.undo()}
      >
        Undo
      </button>
      <button
        type="button"
        data-testid="drop-diagram-redo"
        ?disabled=${!editor.editable || !draft?.canRedo}
        @click=${() => editor.redo()}
      >
        Redo
      </button>
      <button type="button" @click=${() => void this.copyDraft()}>
        ${this.copied || 'Copy source'}
      </button>
      <button
        type="button"
        data-testid="drop-diagram-discard"
        ?disabled=${editor.sending || !(draft?.dirty || editor.stale)}
        @click=${() => editor.discard()}
      >
        Discard draft
      </button>
    </div>`;
  }

  private renderPreview() {
    const { preview } = this.editor;
    const outdated = preview?.state === 'error';
    return html`<div
      class="preview"
      data-testid="drop-diagram-preview"
      data-state=${preview?.state ?? ''}
    >
      ${preview?.image
        ? html`<img
            src=${preview.image.imageUrl}
            width=${preview.image.width}
            height=${preview.image.height}
            ?data-outdated=${outdated}
            alt=${outdated ? 'Last diagram that could be drawn' : 'Diagram preview'}
          />`
        : nothing}
      ${outdated
        ? html`<div
              class="message"
              data-tone="error"
              role="status"
              data-testid="drop-diagram-syntax-error"
              .textContent=${preview?.error ?? ''}
            ></div>
            <button type="button" @click=${() => this.editor.retryPreview()}>Draw again</button>`
        : nothing}
    </div>`;
  }

  /** Controls first: the app's floating button covers the bottom right corner. */
  private renderSend() {
    const { editor } = this;
    const { options, preferred } = this.targets;
    const proposed = this.defaultTarget && dropNoteTargetKey(this.defaultTarget);
    const key = this.targetKey || proposed || (this.defaultTarget === null ? '' : preferred) || '';
    const target = options.find((option) => option.key === key);
    const { blocked } = editor;
    return html`<div class="bar">
      <select
        aria-label="Send to session"
        data-testid="drop-diagram-target"
        ?disabled=${editor.sending}
        .value=${live(target?.key ?? '')}
        @change=${(event: Event) => (this.targetKey = (event.target as HTMLSelectElement).value)}
      >
        <option value="">Choose a session</option>
        ${options.map(
          (option) =>
            html`<option value=${option.key} ?selected=${option.key === target?.key}>
              ${option.label}
            </option>`,
        )}
      </select>
      <button
        type="button"
        data-testid="drop-diagram-send"
        ?disabled=${Boolean(blocked) || !target || editor.sending}
        @click=${() => void editor.send(target)}
      >
        ${editor.sending ? 'Sending' : 'Propose edit'}
      </button>
      <span class="muted">${blocked || 'Sends a proposal. Nothing is published from here.'}</span>
    </div>`;
  }

  protected override render() {
    const { editor } = this;
    const { draft } = editor;
    if (!draft) {
      if (editor.status === 'error')
        return html`<div class="message" data-tone="error" role="alert">${editor.loadError}</div>
          <div class="bar">
            <button type="button" @click=${() => editor.load()}>Retry</button>
          </div>`;
      return html`<div class="message">
        ${editor.status === 'loading' ? 'Loading diagrams…' : 'This drop has no Mermaid diagrams.'}
      </div>`;
    }
    return html`${this.renderBar()}
      ${editor.stale
        ? html`<div class="message" data-tone="stale" role="alert" data-testid="drop-diagram-stale">
            The drop changed since this edit began, so it can no longer be sent. Copy what you need,
            then discard the draft to edit the current version.
          </div>`
        : nothing}
      ${draft.block.readOnly
        ? html`<div class="message">
            ${draft.block.readOnly} It can be viewed here, not edited.
          </div>`
        : nothing}
      ${editor.loadError
        ? html`<div class="message" data-tone="error" role="alert">${editor.loadError}</div>`
        : nothing}
      <div class="panes">
        <textarea
          aria-label="Mermaid source"
          data-testid="drop-diagram-source"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          ?readonly=${!editor.editable}
          .value=${live(draft.value)}
          @input=${(event: Event) => {
            this.copied = '';
            editor.edit((event.target as HTMLTextAreaElement).value);
          }}
          @keydown=${this.onKeyDown}
        ></textarea>
        ${this.renderPreview()}
      </div>
      ${editor.error
        ? html`<div class="message" data-tone="error" role="alert" data-testid="drop-diagram-error">
            ${editor.error}
          </div>`
        : nothing}
      ${editor.notice
        ? html`<div class="message" role="status" data-testid="drop-diagram-notice">
            ${editor.notice}
          </div>`
        : nothing}
      ${this.renderSend()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'drop-diagram-editor': DropDiagramEditor;
  }
}
