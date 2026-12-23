import { html, nothing } from 'lit';

/** The buttons under an answered message: Copy, and Reply where one can be sent. */
export function renderChatMessageActions(input: {
  onCopy: (button: HTMLButtonElement) => void;
  onReply?: () => void;
}) {
  return html`<div class="cm-message-actions">
    <button
      type="button"
      class="cm-copy-message"
      data-testid="chat-copy-message"
      title="Copy message"
      @click=${(event: MouseEvent) => {
        if (event.currentTarget instanceof HTMLButtonElement) input.onCopy(event.currentTarget);
      }}
    >
      Copy
    </button>
    ${input.onReply
      ? html`<button
          type="button"
          class="cm-copy-message"
          data-testid="chat-reply-message"
          title="Reply to this message"
          @click=${input.onReply}
        >
          Reply
        </button>`
      : nothing}
  </div>`;
}
