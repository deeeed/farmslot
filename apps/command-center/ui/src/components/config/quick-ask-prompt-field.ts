import { html } from 'lit';

import { QUICK_ASK_MAX_PROMPT_LENGTH } from '@farmslot/protocol';

import '../shared/voice-field.js';

/** The prompt of a new or an existing quick ask. */
export function renderQuickAskPromptField(input: {
  /** The quick ask, or `new`. */
  subject: string;
  testId: string;
  placeholder?: string;
  value: string;
  change: (value: string) => void;
}) {
  return html`<label class="qa-field">
    <span>Prompt</span>
    <voice-field .subject=${input.subject}>
      <textarea
        class="qa-textarea"
        data-testid=${input.testId}
        aria-label="Prompt"
        maxlength=${QUICK_ASK_MAX_PROMPT_LENGTH}
        placeholder=${input.placeholder ?? ''}
        .value=${input.value}
        @input=${(event: Event) => input.change((event.target as HTMLTextAreaElement).value)}
      ></textarea>
    </voice-field>
  </label>`;
}
