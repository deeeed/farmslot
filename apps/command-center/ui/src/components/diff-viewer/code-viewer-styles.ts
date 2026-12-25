import { html } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** One text for every file opened, so a new viewer brings no style bindings of its own. */
const CSS = `
    code-viewer {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      font-family: ${fonts.mono};
    }
    .cv-header {
      display: flex;
      align-items: center;
      gap: ${spacing.md};
      padding: ${spacing.sm} ${spacing.md};
      background: ${colors.bgCard};
      border-radius: ${radii.md} ${radii.md} 0 0;
      height: 32px;
      box-sizing: border-box;
      flex-shrink: 0;
    }
    .cv-filename {
      color: ${colors.textPrimary};
      font-size: ${fonts.sizeSm};
      font-weight: 600;
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .cv-lang {
      font-size: ${fonts.sizeXs};
      padding: 1px 6px;
      border-radius: 9px;
      background: ${colors.accent}22;
      color: ${colors.accent};
      text-transform: uppercase;
      font-weight: 600;
      letter-spacing: 0.04em;
    }
    .cv-editor {
      flex: 1;
      min-height: 0;
      border-radius: 0 0 ${radii.md} ${radii.md};
      overflow: hidden;
    }
    /* Changed line decorations */
    .cv-changed-line {
      background: rgba(63, 185, 80, 0.08) !important;
    }
    .cv-changed-glyph {
      background: ${colors.statusOk};
      width: 3px !important;
      margin-left: 3px;
      border-radius: 1px;
    }
    /* Comment line decorations */
    .cv-comment-line {
      background: rgba(99, 102, 241, 0.06) !important;
    }
    .cv-selected-line {
      background: rgba(99, 102, 241, 0.2) !important;
    }
    .cv-comment-glyph {
      background: ${colors.accent};
      width: 3px !important;
      margin-left: 3px;
      border-radius: 1px;
    }
    .cv-comment-glyph.resolved {
      background: ${colors.statusOk};
      opacity: 0.5;
    }

    /* Inline thread widgets (ViewZones) */
    .cv-thread-widget {
      background: #1a1a2e;
      border: 1px solid #2a2a44;
      border-left: 3px solid ${colors.accent};
      border-radius: 0 4px 4px 0;
      padding: 6px 10px;
      font-family: ${fonts.mono};
      font-size: 11px;
      color: ${colors.textSecondary};
      line-height: 1.4;
      overflow: hidden;
      box-sizing: border-box;
    }
    .cv-thread-widget.resolved {
      border-left-color: ${colors.statusOk};
      opacity: 0.6;
    }
    .cv-thread-widget.resolved:hover {
      opacity: 0.9;
    }
    .cv-thread-widget.collapsed {
      padding: 3px 10px;
    }

    .cv-tw-header {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 2px;
      font-size: 10px;
    }
    .cv-thread-widget.collapsed .cv-tw-header {
      margin-bottom: 0;
    }
    .cv-tw-toggle {
      font-size: 9px;
      color: ${colors.textMuted};
      width: 10px;
      flex-shrink: 0;
    }
    .cv-tw-collapsed-preview {
      color: ${colors.textMuted};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }
    .cv-tw-author {
      font-weight: 600;
      color: ${colors.textPrimary};
    }
    .cv-tw-badge {
      font-size: 9px;
      padding: 0 4px;
      border-radius: 3px;
      font-weight: 600;
    }
    .cv-tw-badge.resolved {
      background: ${colors.statusOk}22;
      color: ${colors.statusOk};
    }
    .cv-tw-badge.outdated {
      background: ${colors.statusWarn}22;
      color: ${colors.statusWarn};
    }
    .cv-tw-time {
      color: ${colors.textMuted};
      margin-left: auto;
    }

    .cv-tw-body {
      color: ${colors.textSecondary};
      word-break: break-word;
      overflow-wrap: break-word;
      overflow: hidden;
    }
    .cv-tw-body img,
    .cv-tw-body video {
      max-width: 100%;
    }
    .cv-tw-body p {
      margin: 2px 0;
    }
    .cv-tw-body pre {
      background: ${colors.bgBase};
      border: 1px solid #2a2a44;
      border-radius: 3px;
      padding: 3px 6px;
      font-size: 10px;
      overflow-x: auto;
      margin: 3px 0;
    }
    .cv-tw-body code {
      background: ${colors.bgBase};
      padding: 1px 3px;
      border-radius: 2px;
      font-size: 10px;
      color: ${colors.accent};
    }
    .cv-tw-body pre code {
      background: none;
      padding: 0;
      color: ${colors.textSecondary};
    }
    .cv-tw-body a {
      color: ${colors.accent};
      text-decoration: none;
    }
    .cv-tw-body a:hover {
      text-decoration: underline;
    }

    .cv-tw-reply-count {
      color: ${colors.accent};
      font-weight: 600;
    }

    .cv-tw-comment {
      padding: 4px 0;
      border-top: 1px solid #1e1e36;
    }
    .cv-tw-comment:first-child {
      border-top: none;
    }
`;

export const codeViewerStyles = html`<style>
  ${CSS}
</style>`;
