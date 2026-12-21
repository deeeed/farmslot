import { html, type TemplateResult } from 'lit';

/** Monochrome inline SVG `>_` terminal glyph matching Command Center UI's stroke icon style. */
export function renderTerminalGlyph(size = 12, className = 'terminal-glyph'): TemplateResult {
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
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" y1="19" x2="20" y2="19" />
  </svg>`;
}
