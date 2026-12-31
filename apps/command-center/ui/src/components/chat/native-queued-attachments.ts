import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  formatNativeAttachmentBytes,
  Methods,
  type NativeChatAttachmentRef,
  type NativeSessionAttachmentReadResult,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import { openAttachmentPreview } from './native-attachment-preview.js';
import { attachmentKindBadge } from './native-attachments.js';

export type QueuedAttachmentsView = Pick<
  NativeSessionViewState,
  | 'api'
  | 'isConnected'
  | 'selectedId'
  | 'selectedNodeId'
  | 'sentAttachmentPreviews'
  | 'worker'
  | 'workerControl'
>;

/** Reads under way per view, so two rows or a click never fetch the same file twice. */
const reads = new WeakMap<QueuedAttachmentsView, Map<string, Promise<string>>>();

async function readAttachment(
  view: QueuedAttachmentsView,
  { attachmentId, kind, mimeType }: NativeChatAttachmentRef,
): Promise<string> {
  const { selectedId: sessionId, selectedNodeId: executionNodeId } = view;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let chunkIndex = 0, chunkCount = 1; chunkIndex < chunkCount; chunkIndex += 1) {
    const piece = await view.api.request<NativeSessionAttachmentReadResult>(
      Methods.NATIVE_SESSION_ATTACHMENT_READ,
      {
        sessionId,
        executionNodeId,
        attachmentId,
        chunkIndex,
        ...(view.worker ? { worker: view.workerControl } : {}),
      },
    );
    // The view drops its previews when it leaves a conversation; one made later would never go.
    if (
      !view.isConnected ||
      view.selectedId !== sessionId ||
      view.selectedNodeId !== executionNodeId
    )
      throw new Error('The conversation was closed.');
    chunkCount = piece.chunkCount;
    parts.push(Uint8Array.from(atob(piece.contentBase64), (char) => char.charCodeAt(0)));
  }
  // Only an image is ever displayed. Anything else is a download the browser must not run here.
  const type = kind === 'image' ? mimeType : 'application/octet-stream';
  const url = URL.createObjectURL(new Blob(parts, { type }));
  view.sentAttachmentPreviews.set(attachmentId, url);
  return url;
}

/**
 * The object URL of a sent file: this tab's own, or one read from the host. The view owns every
 * URL and revokes them when it leaves the conversation, so the sent turn can still show it.
 */
export function attachmentUrl(
  view: QueuedAttachmentsView,
  ref: NativeChatAttachmentRef,
): Promise<string> {
  const known = view.sentAttachmentPreviews.get(ref.attachmentId);
  if (known) return Promise.resolve(known);
  const pending = reads.get(view) ?? new Map<string, Promise<string>>();
  reads.set(view, pending);
  const key = `${view.selectedNodeId}:${view.selectedId}:${ref.attachmentId}`;
  let read = pending.get(key);
  if (!read) {
    read = readAttachment(view, ref).finally(() => pending.delete(key));
    pending.set(key, read);
  }
  return read;
}

/** A queued message's files: image thumbnails and labeled chips, each opening its preview. */
@customElement('native-queued-attachments')
export class NativeQueuedAttachments extends LitElement {
  @property({ attribute: false }) view!: QueuedAttachmentsView;
  @property({ attribute: false }) items: readonly NativeChatAttachmentRef[] = [];

  /** Images the host could not give, by id, with its reason. Pressing the chip asks again. */
  @state() private failed: ReadonlyMap<string, string> = new Map();

  static styles = css`
    :host {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 4px;
    }
    button {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      box-sizing: border-box;
      max-width: min(220px, 100%);
      min-height: 28px;
      padding: 2px 7px 2px 2px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.md)};
      background: rgba(255, 255, 255, 0.05);
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    button:hover,
    button:focus-visible {
      border-color: ${unsafeCSS(colors.accentHover)};
    }
    img,
    .badge {
      width: 28px;
      height: 28px;
      flex-shrink: 0;
      border-radius: 4px;
    }
    img {
      object-fit: cover;
    }
    .badge {
      display: grid;
      place-items: center;
      background: rgba(255, 255, 255, 0.08);
      color: ${unsafeCSS(colors.textMuted)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 10px;
      font-weight: 700;
    }
    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `;

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has('items')) return;
    for (const ref of this.items) {
      if (ref.kind !== 'image' || this.failed.has(ref.attachmentId)) continue;
      if (!this.view.sentAttachmentPreviews.has(ref.attachmentId)) void this.load(ref);
    }
  }

  private async load(ref: NativeChatAttachmentRef): Promise<void> {
    try {
      await attachmentUrl(this.view, ref);
      this.requestUpdate();
    } catch (error) {
      // The chip stays, says why, and its preview offers the read again.
      const reason = error instanceof Error ? error.message : String(error);
      this.failed = new Map(this.failed).set(ref.attachmentId, reason);
    }
  }

  private open(ref: NativeChatAttachmentRef, event: Event): void {
    openAttachmentPreview({
      attachment: ref,
      load: async () => {
        const url = await attachmentUrl(this.view, ref);
        // A retry that worked also gives the row its thumbnail.
        this.requestUpdate();
        return url;
      },
      trigger: event.currentTarget as HTMLElement,
    });
  }

  override render() {
    return this.items.map((ref) => {
      const src =
        ref.kind === 'image' ? this.view.sentAttachmentPreviews.get(ref.attachmentId) : undefined;
      const failure = src ? undefined : this.failed.get(ref.attachmentId);
      const size = formatNativeAttachmentBytes(ref.byteLength);
      return html`<button
        type="button"
        data-testid="native-queued-attachment"
        data-kind=${ref.kind}
        aria-haspopup="dialog"
        aria-label=${`Preview ${ref.filename}`}
        title=${`${ref.filename} (${ref.mimeType}, ${size})${failure ? `: ${failure}` : ''}`}
        @click=${(event: Event) => this.open(ref, event)}
      >
        ${src
          ? html`<img src=${src} alt="" data-testid="native-queued-attachment-thumb" />`
          : html`<span class="badge" aria-hidden="true">${attachmentKindBadge(ref)}</span>`}
        <span class="name">${ref.filename}</span>
        ${failure ? html`<span aria-hidden="true">!</span>` : nothing}
      </button>`;
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-queued-attachments': NativeQueuedAttachments;
  }
}
