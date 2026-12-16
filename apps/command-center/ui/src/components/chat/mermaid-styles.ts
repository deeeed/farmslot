import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** Chat Mermaid blocks and their Expand dialog; one sheet per document or shadow root. */
export const mermaidCss = `
  cm-mermaid-diagram {
    display: block;
    margin: ${spacing.sm} 0;
    border: 1px solid ${colors.bgCardHover};
    border-radius: ${radii.md};
    background: ${colors.bgSidebar};
    overflow: hidden;
  }
  cm-mermaid-diagram .cmm-head {
    display: flex;
    align-items: center;
    gap: ${spacing.md};
    padding: ${spacing.xs} ${spacing.xs} 0 ${spacing.md};
    color: ${colors.textMuted};
    font-size: ${fonts.sizeXs};
    white-space: nowrap;
    user-select: none;
    flex-wrap: wrap;
  }
  cm-mermaid-diagram .cmm-lang { flex-shrink: 0; }
  /* A narrow pane wraps the buttons onto more lines rather than clipping them. */
  cm-mermaid-diagram .cmm-actions { flex-wrap: wrap; max-width: 100%; }
  cm-mermaid-diagram .cmm-status {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 0 6px;
    border: 1px solid ${colors.bgCardHover};
    border-radius: ${radii.sm};
  }
  cm-mermaid-diagram .cmm-status[data-status='error'] {
    color: ${colors.statusFail};
    border-color: ${colors.statusFail}66;
  }
  cm-mermaid-diagram .cmm-actions,
  .cmm-dialog-bar { display: flex; gap: ${spacing.xs}; margin-left: auto; }
  cm-mermaid-diagram .cmm-actions button,
  .cmm-dialog-bar button {
    font: inherit;
    font-size: ${fonts.sizeXs};
    color: ${colors.textMuted};
    background: transparent;
    border: 1px solid transparent;
    border-radius: ${radii.sm};
    padding: 1px 6px;
    cursor: pointer;
  }
  cm-mermaid-diagram .cmm-actions button:hover:not(:disabled),
  .cmm-dialog-bar button:hover { color: ${colors.textPrimary}; border-color: ${colors.bgCardHover}; }
  cm-mermaid-diagram .cmm-actions button[aria-pressed='true'] { color: ${colors.accent}; }
  cm-mermaid-diagram .cmm-actions button:disabled { opacity: 0.4; cursor: default; }
  cm-mermaid-diagram .cmm-actions button:focus-visible,
  .cmm-dialog-bar button:focus-visible { outline: 2px solid ${colors.accent}; }
  cm-mermaid-diagram .cmm-diagram {
    padding: ${spacing.md};
    overflow-x: auto;
    text-align: center;
  }
  cm-mermaid-diagram .cmm-diagram img { max-width: 100%; height: auto; }
  cm-mermaid-diagram .cmm-pending { min-height: 48px; }
  cm-mermaid-diagram pre.cmm-source {
    margin: 0;
    padding: ${spacing.md};
    background: transparent;
    white-space: pre;
    overflow-x: auto;
  }
  cm-mermaid-diagram[data-wrap='true'] pre.cmm-source { white-space: pre-wrap; overflow-wrap: anywhere; }
  .cmm-dialog {
    width: 90vw;
    height: 85vh;
    max-width: none;
    max-height: none;
    margin: auto;
    padding: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid ${colors.bgCardHover};
    border-radius: ${radii.md};
    background: ${colors.bgSidebar};
    color: ${colors.textPrimary};
    font-family: ${fonts.mono};
  }
  .cmm-dialog:not([open]) { display: none; }
  .cmm-dialog::backdrop { background: rgb(0 0 0 / 60%); }
  .cmm-dialog-bar { margin: 0; padding: ${spacing.sm}; justify-content: flex-end; border-bottom: 1px solid ${colors.bgCardHover}; }
  .cmm-dialog-viewport { position: relative; flex: 1; overflow: hidden; cursor: grab; touch-action: none; }
  .cmm-dialog-viewport:active { cursor: grabbing; }
  .cmm-dialog-stage { position: absolute; top: 0; left: 0; transform-origin: 0 0; }
  .cmm-dialog-stage img { display: block; max-width: none; }
`;
