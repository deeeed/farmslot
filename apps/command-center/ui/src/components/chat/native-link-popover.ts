// ADR-079 section 4: the lazily loaded `+ Link` popover behind the session linked-work bar.
import { html, nothing } from 'lit';

import {
  Methods,
  type NativeSessionLinksUpdateParams,
  type NativeSessionLinksUpdateResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
  parseNativeSessionSearchQuery,
} from '@farmslot/protocol';

import { linkedWorkItems } from './native-linked-work-bar.js';

export const LINK_INPUT_HINT =
  'PR URL, owner/name#123, ticket ABC-123 or jira:ABC-123, run:<id>, artifact:<drop id>';

type LinkInput = { ok: true; add: NativeSessionWorkLinksInput } | { ok: false; error: string };

/**
 * Reads one link from the box with the shared search qualifier grammar. A bare value is tried as a
 * PR, then as a ticket, so pasting a PR URL or a ticket key needs no prefix.
 */
export function parseLinkInput(raw: string, defaultRepo?: string): LinkInput {
  const text = raw.trim();
  if (!text) return { ok: false, error: 'Enter a PR, ticket, run, or drop to link.' };
  const bare = !/^(?:pr|ticket|run|artifact):/i.test(text);
  const candidates = bare ? [`pr:${text}`, `ticket:${text}`] : [text];
  for (const candidate of candidates) {
    const parsed = parseNativeSessionSearchQuery(candidate);
    if (!parsed.ok) continue;
    const { pr, ticket, run, artifact, text: rest } = parsed.value;
    if (rest.length) return { ok: false, error: `Unrecognized link text: ${rest.join(' ')}` };
    if (pr) {
      const repo = pr.repo ?? defaultRepo;
      if (!repo) return { ok: false, error: 'Give the PR as owner/name#number or a PR URL.' };
      const host = pr.host ?? 'github.com';
      const url = `https://${host}/${repo}/pull/${pr.number}`;
      return { ok: true, add: { prs: [{ host, repo, number: pr.number, url }] } };
    }
    if (ticket) {
      const split = ticket.indexOf(':');
      const [tracker, key] =
        split > 0 ? [ticket.slice(0, split), ticket.slice(split + 1)] : ['jira', ticket];
      return { ok: true, add: { tickets: [{ tracker, key }] } };
    }
    if (run) return { ok: true, add: { runIds: [run] } };
    if (artifact) return { ok: true, add: { dropIds: [artifact] } };
  }
  return { ok: false, error: `Not a link: ${LINK_INPUT_HINT}.` };
}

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
        placeholder=${LINK_INPUT_HINT}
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
