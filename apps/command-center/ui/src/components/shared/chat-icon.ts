import { html, type TemplateResult } from 'lit';

/** Monochrome inline SVG chat-bubble glyph matching Command Center UI's stroke icon style. */
export function renderChatGlyph(size = 12, className = 'chat-glyph'): TemplateResult {
  return html`<svg
    class=${className}
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    style="flex-shrink:0"
  >
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>`;
}
