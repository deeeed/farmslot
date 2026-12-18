import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const nativeSessionStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  :host(:fullscreen) {
    width: 100vw;
    height: 100vh;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .bar {
    flex-shrink: 0;
  }
  * {
    box-sizing: border-box;
  }
  a,
  a:visited {
    color: ${unsafeCSS(colors.accentHover)};
    text-decoration: underline;
    text-underline-offset: 2px;
    font-weight: 500;
  }
  a:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  a:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
    border-radius: 3px;
  }
  button,
  input,
  textarea {
    font: inherit;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #323252;
    border-radius: 6px;
    padding: 6px 10px;
  }
  input,
  textarea {
    background: ${unsafeCSS(colors.bgInput)};
  }
  input::placeholder,
  textarea::placeholder {
    color: ${unsafeCSS(colors.textSecondary)};
    opacity: 0.72;
  }
  button {
    cursor: pointer;
    transition:
      border-color 0.14s ease,
      background 0.14s ease,
      color 0.14s ease;
  }
  button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  button:focus-visible,
  input:focus-visible,
  textarea:focus-visible,
  summary:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  button:disabled,
  input:disabled,
  textarea:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
  button.primary,
  button[aria-pressed='true'] {
    color: ${unsafeCSS(colors.textPrimary)};
    background: rgba(99, 102, 241, 0.24);
    border-color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
  }
  button.primary:hover:not(:disabled),
  button[aria-pressed='true']:hover:not(:disabled) {
    background: rgba(99, 102, 241, 0.36);
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    padding: 5px 10px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #262640;
  }
  .bar-group--identity,
  .bar-group--actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    min-width: 0;
  }
  .bar-group--identity {
    flex: 1 1 260px;
  }
  .bar-group--actions {
    margin-left: auto;
    justify-content: flex-end;
  }
  .node-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    max-width: 140px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid rgba(34, 197, 94, 0.35);
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .node-badge--drift {
    border-color: ${unsafeCSS(colors.statusWarn)}99;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .node-badge-label {
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .saved-journal-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid rgba(99, 102, 241, 0.35);
    background: rgba(99, 102, 241, 0.1);
    color: ${unsafeCSS(colors.accentHover)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    white-space: nowrap;
  }
  .saved-journal-pill:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.2);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .host-update-pending-strip {
    display: flex;
    align-items: center;
    padding: 4px 10px;
    background: rgba(99, 102, 241, 0.06);
    border-bottom: 1px solid rgba(99, 102, 241, 0.18);
  }
  .host-update-pending-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.3;
  }
  .host-update-pending-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: ${unsafeCSS(colors.accentHover)};
    opacity: 0.85;
    flex-shrink: 0;
  }
  .bar a,
  .bar a:visited {
    display: inline-flex;
    align-items: center;
    padding: 5px 10px;
    border-radius: 6px;
    border: 1px solid #2f2f4d;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.accentHover)};
    text-decoration: none;
    transition:
      border-color 0.14s ease,
      background 0.14s ease,
      color 0.14s ease;
  }
  .bar a:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-decoration: none;
  }
  .bar sleek-select {
    max-width: min(480px, 70vw);
  }
  native-read-status {
    display: block;
    flex: 0 0 56px;
    min-height: 56px;
  }
  .native-read-status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex: 0 0 56px;
    height: 56px;
    padding: 2px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .native-read-status-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .native-read-status-text > span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .native-read-status-text > .meta {
    white-space: normal;
    line-height: 16px;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    max-height: 32px;
    overflow: hidden;
  }
  .native-read-status button {
    min-height: 44px;
    flex-shrink: 0;
  }
  .native-read-status[data-state='unavailable'] .status {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .meta {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    overflow-wrap: anywhere;
  }
  .identity {
    padding: 4px 10px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    border-bottom: 1px solid #1e1e36;
  }
  /* A header control sits beside its label, so the header stays one row high. */
  .identity > label {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .status {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .status[data-state='idle'] {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .status[data-state='failed'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .status[data-state='closed'] {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .error {
    padding: 8px 10px;
    color: ${unsafeCSS(colors.statusFail)};
    overflow-wrap: anywhere;
  }
  .new-session {
    min-width: 0;
    padding: 12px;
    overflow: auto;
    display: grid;
    gap: 12px;
  }
  label {
    display: grid;
    gap: 5px;
  }
  .inline {
    min-width: 0;
    max-width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .layout {
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    /* Single column; .workspace-split (native-session-split-styles.ts) owns the resizable split. */
    grid-template-columns: minmax(0, 1fr);
    flex: 1;
    min-height: 0;
  }
  .layout.conversation-only {
    grid-template-columns: minmax(0, 1fr);
  }
  .conversation {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  native-workspace {
    border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .timeline {
    --timeline-pad: 12px;
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--timeline-pad);
  }
  /* Zero-height anchor at the bottom of the visible timeline: the jump control never moves content. */
  .jump-anchor {
    position: sticky;
    bottom: 0;
    height: 0;
    display: flex;
    justify-content: center;
  }
  .jump-latest {
    position: absolute;
    bottom: 4px;
    min-height: 44px;
    padding: 0 18px;
    border-radius: 22px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
  }
  article {
    margin: 0 0 14px;
    overflow-wrap: anywhere;
  }
  article.user {
    margin-left: 12%;
    background: ${unsafeCSS(colors.bgCard)};
    border-radius: 6px;
    padding: 10px;
  }
  article.assistant {
    margin-right: 3%;
  }
  pre,
  .text {
    overflow-wrap: anywhere;
    word-break: break-word;
    margin: 6px 0;
    font: inherit;
    line-height: 1.55;
  }
  /* The message keeps its spacing; the template indentation around it does not render.
     Assistant markdown keeps its line breaks as <br> and its code in <pre>. */
  pre,
  .text .body {
    white-space: pre-wrap;
  }
  .message-toggle {
    display: block;
    min-height: 44px;
    margin-top: 6px;
  }
  details {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 4px;
    margin: 5px 0;
    padding: 8px;
  }
  summary {
    cursor: pointer;
  }
  /* A finished turn's tool calls behind one row, just above the turn's end. */
  .timeline article[hidden] {
    display: none;
  }
  .work-toggle {
    min-height: 44px;
    width: 100%;
    text-align: left;
  }
  .work-toggle::before {
    content: '▸ ';
  }
  .work-toggle[aria-expanded='true']::before {
    content: '▾ ';
  }
  details pre,
  .request pre {
    max-height: 240px;
    overflow: auto;
  }
  /* A runner's checklist: done, current and waiting steps. */
  .plan-steps {
    margin: 6px 0 0;
    padding-left: 22px;
    list-style: none;
  }
  /* The mark is generated content, so copying the steps copies their text only. */
  .plan-steps li::before {
    display: inline-block;
    width: 18px;
    margin-left: -18px;
    content: attr(data-mark);
  }
  .plan-steps li.completed {
    color: ${unsafeCSS(colors.textMuted)};
  }
  article.proposal {
    background: ${unsafeCSS(colors.bgCard)};
    border-radius: 6px;
    padding: 10px;
  }
  .plan-copy {
    min-height: 44px;
  }
  /* A turn's changed files; each opens its diff below it. */
  .turn-files {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
  }
  .turn-file {
    min-height: 44px;
    width: 100%;
    text-align: left;
  }
  .turn-files pierre-diff-view {
    display: block;
    max-height: 480px;
    overflow: auto;
  }
  .composer {
    flex-shrink: 0;
    max-height: 70%;
    overflow-y: auto;
    padding: 8px 10px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* A crowded composer scrolls as a whole. Squeezing a child would hide pending approvals inside
     their own scroll box (a scroll container's automatic minimum height is zero). */
  .composer > * {
    flex-shrink: 0;
  }
  .composer textarea {
    width: 100%;
    min-height: 65px;
    max-height: 180px;
    resize: vertical;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .voice-btn--recording {
    border-color: rgba(239, 68, 68, 0.7);
    color: #fca5a5;
  }
  .voice-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: 12px;
  }
  .voice-bar--recording {
    border-color: rgba(239, 68, 68, 0.55);
  }
  .voice-bar--error {
    border-color: rgba(239, 68, 68, 0.55);
    color: #fca5a5;
  }
  .voice-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #ef4444;
    flex-shrink: 0;
  }
  .voice-timer,
  .voice-status,
  .voice-error {
    flex: 1;
    min-width: 0;
  }
  .voice-timer {
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .voice-bar-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .requests {
    max-height: 40vh;
    overflow: auto;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .request {
    border: 1px solid rgba(245, 158, 11, 0.45);
    background: ${unsafeCSS(colors.bgSurface)};
    padding: 12px 14px;
    border-radius: 10px;
    margin: 6px 0;
    display: grid;
    gap: 10px;
  }
  .request h3 {
    font-size: 0.85rem;
    font-weight: 700;
    margin: 0;
  }
  .request-form {
    display: grid;
    gap: 10px;
  }
  fieldset,
  .request-question {
    border: 1px solid #262642;
    border-radius: 8px;
    padding: 10px 12px;
    margin: 0;
    display: grid;
    gap: 8px;
  }
  fieldset legend {
    font-weight: 600;
    padding: 0 4px;
  }
  .request-options {
    display: grid;
    gap: 6px;
  }
  .request-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 9px 11px;
    margin: 0;
    border-radius: 6px;
    border: 1px solid #2d2d4a;
    background: ${unsafeCSS(colors.bgCard)};
    cursor: pointer;
    transition:
      border-color 0.14s ease,
      background 0.14s ease,
      box-shadow 0.14s ease;
  }
  .request-option:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .request-option:has(input:checked) {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.18);
    box-shadow: 0 0 0 1px rgba(129, 140, 248, 0.35);
  }
  .request-option input {
    margin: 2px 0 0;
    accent-color: ${unsafeCSS(colors.accent)};
    flex: none;
  }
  .request-option-body {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .request-option-label {
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .request-option-desc {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
  }
  .request-custom {
    display: grid;
    gap: 4px;
    margin: 2px 0 0;
  }
  .request-custom-label {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  fieldset input[type='text'] {
    width: 100%;
  }
  .empty {
    padding: 24px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  @media (max-width: 1000px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .layout.workspace-visible .conversation {
      display: none;
    }
    .layout:not(.workspace-visible) native-workspace {
      display: none;
    }
    native-workspace {
      border-left: 0;
    }
  }
  .launch-prompt {
    display: grid;
    gap: 12px;
    font-size: 18px;
  }
  .launch-prompt textarea {
    min-height: 200px;
    resize: vertical;
    padding: 16px;
    width: 100%;
    box-sizing: border-box;
  }
  .launch-controls {
    align-items: start;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .launch-controls label {
    align-content: start;
    min-width: 0;
  }
  .launch-advanced summary {
    cursor: pointer;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .launch-advanced > label {
    margin-top: 12px;
  }
  choice-picker,
  sleek-select,
  native-workspace-picker {
    min-width: 0;
    max-width: 100%;
  }
  @media (max-width: 760px) {
    .launch-controls {
      align-items: start;
      grid-template-columns: 1fr;
    }
  }
  .launch-error {
    height: 56px;
    flex-shrink: 0;
    overflow: auto;
    box-sizing: border-box;
  }
  /* Collapsible live thinking drawer */
  article.thinking {
    margin: 4px 0 10px;
  }
  .thinking-card {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.02);
    overflow: hidden;
  }
  .thinking-card.streaming {
    border-color: rgba(167, 139, 250, 0.35);
  }
  .thinking-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 32px;
    padding: 5px 10px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-align: left;
  }
  .thinking-toggle:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    background: rgba(255, 255, 255, 0.03);
  }
  .thinking-pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: ${unsafeCSS(colors.lifecycleHeld)};
    flex-shrink: 0;
    animation: thinking-pulse 1.4s ease-in-out infinite;
  }
  @keyframes thinking-pulse {
    0%,
    100% {
      opacity: 0.35;
      transform: scale(0.85);
    }
    50% {
      opacity: 1;
      transform: scale(1.1);
    }
  }
  .thinking-chevron {
    flex-shrink: 0;
    width: 10px;
  }
  .thinking-label {
    font-weight: 600;
    flex-shrink: 0;
  }
  .thinking-card.streaming .thinking-label {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .thinking-preview {
    color: ${unsafeCSS(colors.textMuted)};
    opacity: 0.75;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .thinking-body {
    margin: 0;
    padding: 8px 10px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.5;
    max-height: 220px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
  /* Live and stopped tool execution output tails */
  .tool-tail-box {
    margin-top: 4px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-left: 2px solid ${unsafeCSS(colors.accent)};
    border-radius: 4px;
    background: rgba(0, 0, 0, 0.28);
    overflow: hidden;
  }
  .tool-tail-box.stopped {
    border-left-color: ${unsafeCSS(colors.textMuted)};
  }
  .tool-tail-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .tool-live-tail,
  .tool-stopped-tail {
    margin: 0;
    padding: 8px 10px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.45;
    max-height: 180px;
    overflow: auto;
  }
  .tool-diff-stats {
    margin-left: 6px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .tool-diff-inline {
    margin-top: 6px;
  }
  .tool-diff-toggle {
    min-height: 32px;
    padding: 4px 10px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .tool-diff-list pierre-diff-view {
    display: block;
    max-height: 280px;
    overflow: auto;
    margin-top: 6px;
  }
  /* Grouped read/search activity fold */
  .activity-group {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 5px;
    padding: 6px 10px;
    margin: 5px 0;
    background: rgba(255, 255, 255, 0.015);
  }
  .activity-group > summary {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .activity-group-items {
    margin-top: 6px;
    padding-left: 8px;
    border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  /* Per-turn telemetry pill */
  .turn-telemetry {
    display: inline-flex;
    align-items: center;
    margin-top: 6px;
    padding: 2px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.025);
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    letter-spacing: 0.01em;
  }
  /* Inline run checklist & step progress strip */
  .run-progress-strip {
    flex-shrink: 0;
    padding: 6px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: rgba(255, 255, 255, 0.02);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .run-progress-toggle {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: 28px;
    padding: 2px 4px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-align: left;
  }
  .run-progress-toggle:hover {
    background: rgba(255, 255, 255, 0.04);
  }
  .run-progress-chevron {
    flex-shrink: 0;
    color: ${unsafeCSS(colors.textMuted)};
    width: 10px;
  }
  .run-badge {
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .run-status-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.statusWarn)};
    font-weight: 600;
    text-transform: lowercase;
  }
  .run-status-pill[data-status='done'] {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: rgba(34, 197, 94, 0.35);
  }
  .run-status-pill[data-status='failed'] {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: rgba(239, 68, 68, 0.4);
  }
  .run-status-pill[data-status='cancelled'] {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .run-active-step {
    color: ${unsafeCSS(colors.textMuted)};
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run-checklist-badge {
    margin-left: auto;
    color: ${unsafeCSS(colors.accent)};
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }
  .run-progress-details {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .run-step-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .run-step-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .run-step-pill[data-step-status='done'] {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .run-step-pill[data-step-status='running'] {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
  }
  .run-step-pill[data-step-status='failed'] {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: rgba(239, 68, 68, 0.45);
  }
  .run-step-pill[data-step-status='blocked'] {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: rgba(245, 158, 11, 0.45);
  }
  .run-checklist-items {
    display: flex;
    flex-direction: column;
    gap: 3px;
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 180px;
    overflow: auto;
  }
  .run-checklist-item {
    display: flex;
    align-items: baseline;
    gap: 6px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .run-checklist-item[data-item-status='done'],
  .run-checklist-item[data-item-status='skipped'] {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .run-checklist-item[data-item-status='running'] {
    color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
  }
  .run-checklist-mark {
    flex-shrink: 0;
    width: 12px;
  }
  .run-checklist-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .run-checklist-subtask {
    color: ${unsafeCSS(colors.textMuted)};
    font-weight: 400;
  }
  /* Multimodal chat attachments */
  .composer.drag-over,
  .new-session.drag-over {
    outline: 2px dashed ${unsafeCSS(colors.accent)};
    outline-offset: -4px;
    background: rgba(56, 189, 248, 0.06);
  }
  .att-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 6px;
  }
  .att-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 240px;
    padding: 4px 6px;
    border-radius: 6px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .att-chip-error {
    border-color: rgba(239, 68, 68, 0.6);
  }
  .att-thumb {
    width: 30px;
    height: 30px;
    border-radius: 4px;
    object-fit: cover;
    flex-shrink: 0;
  }
  .att-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 30px;
    height: 30px;
    padding: 0 4px;
    border-radius: 4px;
    background: ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.accent)};
    font-size: 10px;
    font-weight: 700;
    flex-shrink: 0;
  }
  .att-icon-sm {
    min-width: 22px;
    height: 18px;
    font-size: 9px;
  }
  .att-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 1px;
  }
  .att-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .att-sub {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .att-chip-error .att-sub {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .att-remove,
  .att-retry {
    border: 0;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    padding: 2px 4px;
    font-size: 13px;
    line-height: 1;
    border-radius: 4px;
  }
  .att-remove:hover,
  .att-retry:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .att-retry {
    color: ${unsafeCSS(colors.accent)};
    font-size: 11px;
    font-weight: 600;
  }
  .attach-btn {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 4px 8px;
  }
  .attach-hint {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    align-self: center;
  }
  .msg-attachments {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 6px;
  }
  .msg-att-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 7px;
    border-radius: 6px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: rgba(255, 255, 255, 0.03);
    font-size: ${unsafeCSS(fonts.sizeXs)};
    max-width: 240px;
  }
  .msg-att-thumb {
    width: 28px;
    height: 28px;
    border-radius: 4px;
    object-fit: cover;
    flex-shrink: 0;
  }
  .msg-att-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .msg-att-size {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    flex-shrink: 0;
  }
  .display-mode-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .display-mode-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.textSecondary)};
  }
  .display-mode-pill[data-mode='quiet'] {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.16);
  }
  .display-mode-pill[data-mode='quiet'] .display-mode-dot {
    background: ${unsafeCSS(colors.accent)};
  }
  .display-mode-pill[data-mode='verbose'] {
    border-color: ${unsafeCSS(colors.statusWarn)};
    background: rgba(245, 158, 11, 0.14);
  }
  .display-mode-pill[data-mode='verbose'] .display-mode-dot {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .artifacts-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    border-color: rgba(99, 102, 241, 0.55);
    background: rgba(99, 102, 241, 0.12);
  }
  .quiet-turn-row {
    margin: 0 0 10px;
  }
  .quiet-turn-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid #323252;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    max-width: 100%;
  }
  .quiet-turn-pill.streaming {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
    background: rgba(99, 102, 241, 0.12);
  }
  .quiet-turn-chevron {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .quiet-turn-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .quiet-turn-details {
    margin-top: 8px;
    padding-left: 12px;
    border-left: 2px solid #2e2e4c;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .slash-menu {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px;
    margin-bottom: 4px;
    border: 1px solid #35355a;
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    max-height: 220px;
    overflow-y: auto;
  }
  .slash-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    text-align: left;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .slash-menu-item:hover,
  .slash-menu-item.selected {
    background: ${unsafeCSS(colors.bgCardHover)};
    border-color: rgba(99, 102, 241, 0.55);
  }
  .slash-menu-cmd {
    font-weight: 700;
    color: ${unsafeCSS(colors.accentHover)};
    flex-shrink: 0;
  }
  .slash-menu-desc {
    color: ${unsafeCSS(colors.textSecondary)};
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .slash-menu-badge {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid #323252;
    color: ${unsafeCSS(colors.textSecondary)};
    flex-shrink: 0;
  }
  .slash-menu-badge.active {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
    background: rgba(99, 102, 241, 0.24);
  }
  .slash-notice {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.accentHover)};
    margin: 0;
  }
  .artifacts-drawer {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid #262640;
    background: ${unsafeCSS(colors.bgSurface)};
    max-height: 260px;
    overflow-y: auto;
    flex-shrink: 0;
  }
  .artifacts-drawer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .artifacts-drawer-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    letter-spacing: 0.02em;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .artifacts-drawer-close {
    padding: 3px 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .artifacts-drawer-list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 8px;
  }
  .artifacts-drawer-item {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    text-align: left;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid #323252;
    background: ${unsafeCSS(colors.bgCard)};
  }
  .artifacts-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
  }
  .artifacts-kind-badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid rgba(99, 102, 241, 0.55);
    background: rgba(99, 102, 241, 0.16);
    color: ${unsafeCSS(colors.accentHover)};
    flex-shrink: 0;
  }
  .artifacts-item-title {
    font-weight: 600;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
  }
  .artifacts-receipt-badge {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(0, 255, 136, 0.14);
    color: ${unsafeCSS(colors.statusOk)};
    flex-shrink: 0;
  }
  .artifacts-item-summary {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    width: 100%;
  }
  article.artifact-highlight {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 4px;
    border-radius: 6px;
  }
  /* Mid-turn Queue / Steer / Stop composer parity */
  .composer-note {
    margin: 0;
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .btn-steer {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)};
    color: #fff;
    font-weight: 600;
  }
  .btn-queue-secondary {
    border-color: rgba(99, 102, 241, 0.45);
    background: rgba(99, 102, 241, 0.12);
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .btn-stop {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-color: rgba(239, 68, 68, 0.55);
    background: rgba(239, 68, 68, 0.14);
    color: ${unsafeCSS(colors.statusFail)};
    font-weight: 600;
  }
  .btn-stop.icon-only {
    padding: 5px 8px;
    min-width: 30px;
  }
  .stop-square {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    background: currentColor;
    flex-shrink: 0;
  }
  .queued-strip {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 4px;
  }
  .queued-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid rgba(99, 102, 241, 0.4);
    background: rgba(99, 102, 241, 0.1);
    font-size: ${unsafeCSS(fonts.sizeXs)};
    min-width: 0;
  }
  .queued-badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(99, 102, 241, 0.24);
    color: ${unsafeCSS(colors.accentHover)};
    flex-shrink: 0;
  }
  .queued-preview {
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
  }
  .queued-meta {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    flex-shrink: 0;
  }
  .queued-steer {
    padding: 2px 7px;
    font-size: 11px;
    flex-shrink: 0;
    border-color: rgba(99, 102, 241, 0.55);
    background: rgba(99, 102, 241, 0.22);
    color: ${unsafeCSS(colors.accentHover)};
  }
  .queued-cancel {
    padding: 2px 7px;
    font-size: 11px;
    flex-shrink: 0;
  }
  /* Live context fill meter pill & popover */
  .context-meter-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .context-meter-bar {
    width: 34px;
    height: 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
    display: inline-flex;
    flex-shrink: 0;
  }
  .context-meter-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: ${unsafeCSS(colors.statusOk)};
    transition: width 150ms ease;
  }
  .context-meter-pill[data-tone='warn'] {
    border-color: rgba(245, 158, 11, 0.55);
    background: rgba(245, 158, 11, 0.14);
  }
  .context-meter-pill[data-tone='warn'] .context-meter-fill {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .context-meter-pill[data-tone='critical'] {
    border-color: rgba(239, 68, 68, 0.65);
    background: rgba(239, 68, 68, 0.16);
  }
  .context-meter-pill[data-tone='critical'] .context-meter-fill {
    background: ${unsafeCSS(colors.statusFail)};
  }
  .context-meter-label {
    font-variant-numeric: tabular-nums;
  }
  .context-popover {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    flex-shrink: 0;
  }
  .context-popover-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .context-popover-title-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .context-popover-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .context-popover-source {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .context-popover-close {
    padding: 2px 8px;
    font-size: 11px;
  }
  .context-popover-track {
    width: 100%;
    max-width: 360px;
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
  }
  .context-popover-fill {
    height: 100%;
    border-radius: 999px;
    background: ${unsafeCSS(colors.statusOk)};
    transition: width 150ms ease;
  }
  .context-popover[data-tone='warn'] .context-popover-fill {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .context-popover[data-tone='critical'] .context-popover-fill {
    background: ${unsafeCSS(colors.statusFail)};
  }
  .context-popover-detail {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    font-variant-numeric: tabular-nums;
  }
  .context-popover-breakdown {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .context-popover-hint {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .context-popover[data-tone='critical'] .context-popover-hint {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .context-popover-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .drawer-shortcut-kbd {
    display: inline-flex;
    align-items: center;
    margin-left: 6px;
    padding: 1px 5px;
    border-radius: 4px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    line-height: 1.3;
  }
  .quick-steer-bar {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    padding: 1px 0;
  }
  .quick-steer-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    line-height: 1.4;
    white-space: nowrap;
    cursor: pointer;
  }
  .quick-steer-chip:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .quick-steer-chip[data-quick-ask='true'] {
    border-color: rgba(99, 102, 241, 0.34);
    background: rgba(99, 102, 241, 0.08);
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .quick-steer-chip[data-quick-ask='true']:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.18);
  }
  .quick-steer-chip-glyph {
    color: ${unsafeCSS(colors.accentHover)};
    font-size: 10px;
    line-height: 1;
  }
  .quick-steer-chip--config {
    margin-left: auto;
    padding: 3px 8px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .quick-steer-chip[data-tone='accent'] {
    border-color: rgba(99, 102, 241, 0.5);
    background: rgba(99, 102, 241, 0.14);
    color: ${unsafeCSS(colors.accentHover)};
  }
  .quick-steer-chip[data-tone='warn'] {
    border-color: rgba(245, 158, 11, 0.55);
    background: rgba(245, 158, 11, 0.14);
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;
