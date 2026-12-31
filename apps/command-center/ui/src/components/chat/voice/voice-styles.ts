import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../../styles/theme-tokens.js';

/** The Voice button's bar, and the recordings that are not in the message yet. */
export const voiceStyles = css`
  .voice-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 26px;
    padding: 4px 8px;
  }
  button.voice-btn--recording[aria-pressed='true'] {
    border-color: rgba(239, 68, 68, 0.7);
    background: rgba(239, 68, 68, 0.18);
    color: #fca5a5;
  }
  .voice-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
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
  .voice-status {
    flex: 1;
    min-width: 0;
  }
  /* The buttons go below the explanation when both do not fit beside each other. */
  .voice-error {
    flex: 1 1 260px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .voice-timer {
    font-family: ${unsafeCSS(fonts.mono)};
  }
  /* Fills the bar between the time and the buttons, also before its file is loaded. */
  voice-waveform {
    position: relative;
    display: flex;
    flex: 1 1 110px;
    align-items: center;
    justify-content: center;
    min-width: 0;
    height: 26px;
    overflow: hidden;
  }
  .voice-bar local-voice-model {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-width: 0;
  }
  .voice-bar progress {
    flex: 1;
    min-width: 80px;
    accent-color: ${unsafeCSS(colors.accent)};
  }
  .voice-bar-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .voice-clips {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
  }
  voice-clip-bubble {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: min(420px, 100%);
    padding: 8px 10px;
    border: 1px solid ${unsafeCSS(colors.accent)};
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgCard)};
    font-size: 12px;
  }
  voice-clip-bubble[data-stage='failed'] {
    border-color: rgba(239, 68, 68, 0.55);
  }
  .voice-clip-replay {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .voice-clip-time {
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .voice-clip-partial,
  .voice-clip-microphone {
    margin: 0;
    color: ${unsafeCSS(colors.textSecondary)};
    overflow-wrap: anywhere;
  }
  voice-clip-bubble progress {
    width: 100%;
    accent-color: ${unsafeCSS(colors.accent)};
  }
  .voice-clip-error {
    color: #fca5a5;
    overflow-wrap: anywhere;
  }
`;
