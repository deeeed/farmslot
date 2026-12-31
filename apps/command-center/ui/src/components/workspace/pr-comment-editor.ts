import { html } from 'lit';

import '../shared/voice-field.js';

export interface PrCommentEditorInput {
  /** What the comment is about. */
  subject: string;
  className: string;
  placeholder?: string;
  value: string;
  change: (value: string) => void;
  /** Cmd+Enter or Ctrl+Enter. */
  submit: () => void;
  /** Escape. */
  cancel?: () => void;
}

/** The text of a review summary, a new comment, a reply or an edit. */
export function renderPrCommentEditor(input: PrCommentEditorInput) {
  return html`<voice-field .subject=${input.subject}>
    <textarea
      class=${input.className}
      placeholder=${input.placeholder ?? ''}
      .value=${input.value}
      @input=${(event: Event) => input.change((event.target as HTMLTextAreaElement).value)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) input.submit();
        if (event.key === 'Escape') input.cancel?.();
      }}
    ></textarea>
  </voice-field>`;
}
