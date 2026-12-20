import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

const c = (value: string) => unsafeCSS(value);

export const outlineStyles = css`
  :host {
    --prompt: #6cb6ff;
    --plan: #b392f0;
    --link: #56d364;
    --error: ${c(colors.statusFail)};
    --match: #ffd166;
    display: flex;
    min-height: 0;
    color: ${c(colors.textPrimary)};
    font-size: ${c(fonts.sizeSm)};
  }
  :host([hidden]) {
    display: none;
  }
  .column {
    display: flex;
    flex-direction: column;
    width: 20px;
    border-left: 1px solid ${c(colors.bgCardHover)};
    background: ${c(colors.bgInput)};
  }
  button {
    font: inherit;
    color: inherit;
    background: none;
    border: 1px solid transparent;
    border-radius: ${c(radii.sm)};
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  :focus-visible {
    outline: 2px solid ${c(colors.accent)};
    outline-offset: -1px;
  }
  .open {
    height: 28px;
    padding: 0;
    color: ${c(colors.textSecondary)};
  }
  .rail {
    position: relative;
    flex: 1;
    min-height: 0;
    cursor: pointer;
    touch-action: none;
    user-select: none;
  }
  .rail i {
    position: absolute;
    left: 3px;
    right: 3px;
    border-radius: 2px;
    pointer-events: none;
  }
  .rail .unloaded {
    left: 0;
    right: 0;
    border-radius: 0;
    background: repeating-linear-gradient(
      135deg,
      ${c(colors.bgCardHover)} 0 3px,
      transparent 3px 7px
    );
  }
  .rail .mark,
  .rail .match {
    height: 3px;
    background: var(--prompt);
  }
  .rail .mark.plan {
    background: var(--plan);
  }
  .rail .mark.link {
    background: var(--link);
  }
  .rail .mark.error {
    background: var(--error);
  }
  .rail .match {
    left: 0;
    right: 0;
    background: var(--match);
  }
  .rail .chapter {
    background: color-mix(in srgb, var(--plan) 35%, transparent);
    min-height: 2px;
  }
  .rail .chapter.odd {
    background: color-mix(in srgb, var(--prompt) 35%, transparent);
  }
  .rail .current {
    left: 0;
    right: 0;
    height: 2px;
    margin-top: -1px;
    background: ${c(colors.textPrimary)};
  }
  .scrub-label {
    position: absolute;
    right: 100%;
    margin-right: 6px;
    transform: translateY(-50%);
    max-width: 240px;
    padding: 3px 8px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    pointer-events: none;
    border-radius: ${c(radii.sm)};
    border: 1px solid ${c(colors.bgCardHover)};
    background: ${c(colors.bgCard)};
    z-index: 3;
  }
  .panel {
    display: flex;
    flex-direction: column;
    width: 280px;
    min-height: 0;
    /* A panel too short for its parts scrolls as a whole. */
    overflow: hidden auto;
    border-left: 1px solid ${c(colors.bgCardHover)};
    background: ${c(colors.bgSurface)};
  }
  :host([overlay]) .panel {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 20px;
    width: min(300px, calc(100% - 20px));
    z-index: 4;
    box-shadow: -8px 0 24px rgba(0, 0, 0, 0.4);
  }
  .tabs {
    display: flex;
    flex: none;
    border-bottom: 1px solid ${c(colors.bgCardHover)};
  }
  .tabs button {
    flex: 1;
    min-height: 32px;
    padding: 4px 2px;
    border-radius: 0;
    color: ${c(colors.textSecondary)};
  }
  .tabs button[aria-pressed='true'] {
    color: ${c(colors.textPrimary)};
    border-bottom: 2px solid ${c(colors.accent)};
  }
  .tabs .close {
    flex: 0 0 32px;
  }
  .body {
    flex: 1;
    min-height: 120px;
    overflow: hidden auto;
    padding: 10px;
  }
  .origin {
    flex: none;
    padding: 8px 10px;
    border-bottom: 1px solid ${c(colors.bgCardHover)};
  }
  .origin .actions {
    align-items: center;
    margin: 8px 0 0;
  }
  .prompt-head {
    display: flex;
    gap: 6px;
  }
  .prompt-head button {
    padding: 3px 4px;
    color: ${c(colors.textSecondary)};
  }
  .prompt-head button:first-child {
    flex: 1;
    text-align: left;
  }
  .prompt {
    padding: 0 4px;
    overflow: hidden;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow-wrap: anywhere;
  }
  .prompt.whole {
    display: block;
    max-height: 30vh;
    overflow-y: auto;
    white-space: pre-wrap;
  }
  .origin p,
  .body p {
    margin: 8px 0;
    color: ${c(colors.textSecondary)};
    overflow-wrap: anywhere;
  }
  p[role='alert'] {
    color: var(--error);
  }
  p button,
  .more,
  .actions button,
  .matches button {
    padding: 3px 8px;
    border-color: ${c(colors.bgCardHover)};
    background: ${c(colors.bgCard)};
  }
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .entry {
    display: block;
    width: 100%;
    padding: 5px 6px 5px 8px;
    text-align: left;
    overflow-wrap: anywhere;
    border-left: 3px solid var(--prompt);
    border-radius: 0;
    margin-bottom: 2px;
  }
  .entry:hover,
  .entry[aria-current] {
    background: ${c(colors.bgCardHover)};
  }
  .entry.plan,
  .chapter-entry[data-source='model'] {
    border-left-color: var(--plan);
  }
  .entry.link {
    border-left-color: var(--link);
  }
  .entry.error {
    border-left-color: var(--error);
  }
  .entry small {
    display: block;
    color: ${c(colors.textSecondary)};
  }
  .chips,
  .cloud,
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 6px;
    margin-bottom: 10px;
  }
  .scope {
    display: flex;
    gap: 4px;
    margin-bottom: 10px;
  }
  .scope button {
    padding: 2px 8px;
    color: ${c(colors.textSecondary)};
  }
  .scope button[aria-pressed='true'] {
    color: ${c(colors.textPrimary)};
    background: ${c(colors.bgCardHover)};
  }
  .chip {
    padding: 2px 8px;
    border-radius: 10px;
    border-color: currentColor;
    color: var(--prompt);
  }
  .chip.plan,
  .word.symbol {
    color: var(--plan);
  }
  .chip.link,
  .word.command {
    color: var(--link);
  }
  .chip.error {
    color: var(--error);
  }
  .chip[aria-pressed='false'] {
    opacity: 0.45;
    text-decoration: line-through;
  }
  .cloud {
    align-items: baseline;
  }
  .word {
    padding: 1px 4px;
    max-width: 100%;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .word.file {
    color: var(--prompt);
  }
  .word[aria-pressed='true'] {
    color: ${c(colors.bgInput)};
    background: var(--match);
  }
  .s1 {
    font-size: 12px;
  }
  .s2 {
    font-size: 14px;
  }
  .s3 {
    font-size: 16px;
  }
  .s4 {
    font-size: 19px;
  }
  .s5 {
    font-size: 22px;
  }
  .matches {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .matches span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .titles {
    margin-top: 14px;
    padding-top: 10px;
    border-top: 1px solid ${c(colors.bgCardHover)};
  }
  .titles review-dispatch-picker {
    margin: 4px 0 8px;
  }
  .switch {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  @media (pointer: coarse) {
    .tabs button,
    .entry,
    .chip,
    .scope button,
    .word,
    .actions button,
    .prompt-head button,
    .matches button {
      min-height: 40px;
    }
    .open {
      height: 40px;
    }
  }
`;

/** For the chat view itself. */
export const timelineFrameStyles = css`
  /* The conversation and, beside it, its outline rail. */
  .timeline-frame {
    position: relative;
    flex: 1;
    display: flex;
    min-height: 0;
    min-width: 0;
  }
  .timeline-frame[hidden] {
    display: none;
  }
`;
