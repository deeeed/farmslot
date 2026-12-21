import { css, unsafeCSS } from 'lit';

import { colors } from '../../styles/theme-tokens.js';

export const workbenchStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 520px;
    color: var(--fa-text-primary, #e4e4f0);
    background: var(--fa-bg-primary, #0f0f1a);
    font-family: var(--fa-font-sans, system-ui, -apple-system, sans-serif);
    font-size: 13px;
  }

  .wb-shell {
    display: grid;
    grid-template-columns: minmax(320px, 420px) minmax(0, 1fr);
    flex: 1;
    min-height: 0;
    border-top: 1px solid var(--fa-border, #23233a);
  }

  @media (max-width: 900px) {
    .wb-shell {
      grid-template-columns: 1fr;
    }
  }

  .wb-rail {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--fa-border, #23233a);
    background: var(--fa-bg-secondary, #131324);
  }

  .wb-rail-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px 8px;
    border-bottom: 1px solid var(--fa-border, #23233a);
  }

  .wb-rail-title {
    font-weight: 700;
    font-size: 14px;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .wb-controls {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--fa-border, #23233a);
  }

  .wb-chip-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .wb-chip {
    appearance: none;
    border: 1px solid var(--fa-border, #2a2a44);
    background: var(--fa-bg-tertiary, #1a1a30);
    color: var(--fa-text-secondary, #a8a8c4);
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .wb-chip:hover {
    border-color: var(--fa-accent, #6366f1);
    color: var(--fa-text-primary, #e4e4f0);
  }

  .wb-chip.active {
    background: var(--fa-accent-muted, rgba(99, 102, 241, 0.22));
    border-color: var(--fa-accent, #6366f1);
    color: var(--fa-text-primary, #ffffff);
    font-weight: 600;
  }

  .wb-search {
    width: 100%;
    box-sizing: border-box;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--fa-border, #2a2a44);
    background: var(--fa-bg-primary, #0f0f1a);
    color: var(--fa-text-primary, #e4e4f0);
    font-size: 12px;
  }

  .wb-list {
    flex: 1;
    overflow-y: auto;
    padding: 6px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .wb-group-head {
    display: flex;
    justify-content: space-between;
    font-size: 11px;
    font-weight: 700;
    color: var(--fa-text-secondary, #a8a8c4);
    padding: 6px 4px 2px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .wb-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: var(--fa-bg-tertiary, #18182e);
    cursor: pointer;
    text-align: left;
    color: inherit;
    width: 100%;
    box-sizing: border-box;
  }

  .wb-row:hover {
    border-color: var(--fa-border-hover, #393960);
  }

  .wb-row.selected {
    border-color: var(--fa-accent, #6366f1);
    background: var(--fa-accent-subtle, rgba(99, 102, 241, 0.14));
  }

  .wb-row.redacted {
    opacity: 0.78;
    border-style: dashed;
    border-color: var(--fa-border, #2e2e4c);
  }

  .wb-row-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .wb-row-title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .wb-row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--fa-text-secondary, #a8a8c4);
  }

  .wb-badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 5px;
    border-radius: 4px;
    background: #23233e;
    color: #c7c7e2;
  }

  .wb-badge[data-archetype='run'] {
    background: rgba(56, 189, 248, 0.18);
    color: #7dd3fc;
  }

  .wb-badge[data-archetype='lead'] {
    background: rgba(168, 85, 247, 0.22);
    color: #d8b4fe;
  }

  .wb-badge[data-archetype='copilot'] {
    background: rgba(250, 204, 21, 0.2);
    color: #fde047;
  }

  .wb-badge[data-archetype='terminal'] {
    background: rgba(52, 211, 153, 0.18);
    color: #6ee7b7;
  }

  .wb-attention {
    font-size: 10px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(245, 158, 11, 0.22);
    color: #fbbf24;
  }

  .wb-lease-pill {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 4px;
    background: rgba(99, 102, 241, 0.2);
    color: #c7d2fe;
  }

  .wb-multi-repo-pill,
  .wb-pr-stack-pill {
    flex-shrink: 0;
    font-size: 10px;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
    white-space: nowrap;
  }

  .wb-multi-repo-pill {
    background: rgba(99, 102, 241, 0.22);
    border: 1px solid rgba(99, 102, 241, 0.45);
    color: #c7d2fe;
  }

  .wb-pr-stack-pill {
    background: rgba(52, 211, 153, 0.16);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: #6ee7b7;
  }

  .wb-lease-strip {
    border-top: 1px solid var(--fa-border, #23233a);
    padding: 8px 10px;
    background: var(--fa-bg-primary, #0d0d18);
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 180px;
    overflow-y: auto;
  }

  .wb-lease-strip-title {
    font-size: 11px;
    font-weight: 700;
    color: var(--fa-text-secondary, #a8a8c4);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .wb-claim-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    padding: 4px 6px;
    border-radius: 6px;
    background: var(--fa-bg-tertiary, #18182e);
  }

  .wb-link-btn {
    appearance: none;
    border: none;
    background: none;
    color: var(--fa-accent-light, #a5b4fc);
    cursor: pointer;
    padding: 0;
    font: inherit;
    text-decoration: underline;
  }

  .wb-pr-link {
    color: var(--fa-accent-light, #a5b4fc);
  }

  .wb-link-btn:hover,
  .wb-pr-link:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .wb-row:focus-visible,
  .wb-link-btn:focus-visible,
  .wb-pr-link:focus-visible,
  .wb-tab:focus-visible {
    outline: 1.5px solid ${unsafeCSS(colors.accent)};
    outline-offset: -1px;
  }

  .wb-inspector {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    background: var(--fa-bg-primary, #0f0f1a);
  }

  .wb-inspector-head {
    padding: 12px 16px;
    border-bottom: 1px solid var(--fa-border, #23233a);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .wb-inspector-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .wb-inspector-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
  }

  .wb-banner {
    padding: 8px 10px;
    border-radius: 6px;
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.4);
    color: #fcd34d;
    font-size: 12px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .wb-tabs {
    display: flex;
    gap: 4px;
    padding: 8px 16px 0;
    border-bottom: 1px solid var(--fa-border, #23233a);
    overflow-x: auto;
  }

  .wb-tab {
    appearance: none;
    border: none;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--fa-text-secondary, #a8a8c4);
    padding: 6px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .wb-tab:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .wb-tab.active {
    color: var(--fa-text-primary, #ffffff);
    border-bottom-color: var(--fa-accent, #6366f1);
  }

  .wb-inspector-body {
    flex: 1;
    overflow-y: auto;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .wb-card {
    background: var(--fa-bg-secondary, #131324);
    border: 1px solid var(--fa-border, #23233a);
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .wb-empty {
    padding: 24px 16px;
    color: var(--fa-text-secondary, #a8a8c4);
    text-align: center;
  }

  .wb-error {
    padding: 8px 12px;
    color: #fca5a5;
    background: rgba(239, 68, 68, 0.12);
    border-bottom: 1px solid rgba(239, 68, 68, 0.35);
    font-size: 12px;
  }
`;
