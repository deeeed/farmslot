// ADR-079 section 4: the lazily loaded `+ Link` popover behind the session linked-work bar.
import { html, nothing } from 'lit';

import {
  Methods,
  type NativeSessionLinksUpdateParams,
  type NativeSessionLinksUpdateResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksRemoval,
  SESSION_WORK_LINK_HINT,
} from '@farmslot/protocol';

import { linkedWorkItems } from './native-linked-work-bar.js';

/** Loaded with the popover so the parser stays out of the session view's first paint. */
export { parseSessionWorkLinkInput, SESSION_WORK_LINK_HINT } from '@farmslot/protocol';

export function updateSessionLinks(
  gateway: { request<T>(method: string, params?: unknown): Promise<T> },
  params: NativeSessionLinksUpdateParams,
): Promise<NativeSessionLinksUpdateResult> {
  return gateway.request<NativeSessionLinksUpdateResult>(
    Methods.NATIVE_SESSION_LINKS_UPDATE,
    params,
  );
}

export interface LinkPopoverContext {
  links: NativeSessionWorkLinks | undefined;
  draft: string;
  busy: boolean;
  error: string;
  onDraft(value: string): void;
  onAdd(): void;
  onRemove(remove: NativeSessionWorkLinksRemoval): void;
  onClose(): void;
}

export function renderLinkPopover(ctx: LinkPopoverContext) {
  const items = linkedWorkItems(ctx.links);
  return html`<div
    class="link-popover"
    role="dialog"
    aria-label="Manage linked work"
    data-testid="native-link-popover"
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === 'Escape') ctx.onClose();
    }}
  >
    <form
      @submit=${(event: Event) => {
        event.preventDefault();
        ctx.onAdd();
      }}
    >
      <input
        type="text"
        aria-label="Link a PR, ticket, run, or drop"
        placeholder=${SESSION_WORK_LINK_HINT}
        data-testid="native-link-input"
        .value=${ctx.draft}
        ?disabled=${ctx.busy}
        @input=${(event: Event) => ctx.onDraft((event.target as HTMLInputElement).value)}
      />
      <button type="submit" data-testid="native-link-add" ?disabled=${ctx.busy}>Link</button>
      <button type="button" @click=${ctx.onClose}>Close</button>
    </form>
    ${ctx.error
      ? html`<div class="link-error" role="alert" data-testid="native-link-error">
          ${ctx.error}
        </div>`
      : nothing}
    <ul>
      ${items.map(
        (item) =>
          html`<li data-link-kind=${item.kind} data-link-id=${item.id}>
            <span>${item.label}</span>
            ${item.auto ? html`<span>auto</span>` : nothing}
            <button
              type="button"
              data-testid="native-link-remove"
              ?disabled=${ctx.busy}
              title=${item.auto
                ? 'Dismiss: auto-attachment will not add it again'
                : 'Remove this link'}
              @click=${() => ctx.onRemove(item.remove)}
            >
              ${item.auto ? 'Dismiss' : 'Remove'}
            </button>
          </li>`,
      )}
    </ul>
  </div>`;
}
