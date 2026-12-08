import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

type ScopeSelector = (selector: string) => string;

function renderMediaToolbarStyles(s: ScopeSelector): string {
  return `
    ${s('.media-pane')} {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      min-width: 0;
      height: 100%;
      overflow: hidden;
      background: ${colors.bgBase};
      color: ${colors.textPrimary};
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeXs};
    }
    ${s('.media-toolbar')} {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      background: ${colors.bgSurface};
      border-bottom: 1px solid #1e1e36;
      flex-shrink: 0;
    }
    ${s('.media-toolbar .ws-segmented')} {
      display: inline-flex;
      gap: 1px;
    }
    ${s('.media-toolbar .ws-segmented button')} {
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeXs};
      padding: 3px 8px;
      border: 1px solid #2a2a44;
      background: transparent;
      color: ${colors.textMuted};
      cursor: pointer;
      border-radius: 0;
    }
    ${s('.media-toolbar .ws-segmented button:first-child')} {
      border-radius: ${radii.sm} 0 0 ${radii.sm};
    }
    ${s('.media-toolbar .ws-segmented button:last-child')} {
      border-radius: 0 ${radii.sm} ${radii.sm} 0;
    }
    ${s('.media-toolbar .ws-segmented button:hover')} {
      color: ${colors.textPrimary};
      background: rgba(99, 102, 241, 0.08);
    }
    ${s('.media-toolbar .ws-segmented button[aria-pressed="true"], .media-toolbar .ws-segmented button.active')} {
      background: ${colors.accent}22;
      border-color: ${colors.accent}66;
      color: ${colors.accent};
    }
    ${s('.media-meta-group')} {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      margin-left: auto;
    }
    ${s('.media-badge')} {
      padding: 2px 6px;
      border-radius: ${radii.sm};
      background: ${colors.bgCard};
      border: 1px solid #262640;
      color: ${colors.textSecondary};
      font-size: ${fonts.sizeXs};
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    ${s('.media-action-link')} {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: ${radii.sm};
      border: 1px solid #2a2a44;
      background: ${colors.bgCard};
      color: ${colors.textPrimary};
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeXs};
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
    }
    ${s('.media-action-link:hover')} {
      background: ${colors.bgCardHover};
      border-color: ${colors.accent}66;
    }
  `;
}

function renderMediaStageStyles(s: ScopeSelector): string {
  return `
    ${s('.media-stage')} {
      flex: 1;
      min-height: 0;
      min-width: 0;
      overflow: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    ${s('.media-stage.media-zoom-actual')} {
      align-items: flex-start;
      justify-content: flex-start;
    }
    ${s('.media-stage img')} {
      display: block;
      border-radius: 2px;
    }
    ${s('.media-stage.media-zoom-fit img')} {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
    }
    ${s('.media-stage.media-zoom-actual img')} {
      width: auto;
      height: auto;
      max-width: none;
      max-height: none;
    }
    ${s('.media-bg-checker')} {
      background-color: #1a1a28;
      background-image:
        linear-gradient(45deg, #26263a 25%, transparent 25%),
        linear-gradient(-45deg, #26263a 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #26263a 75%),
        linear-gradient(-45deg, transparent 75%, #26263a 75%);
      background-size: 16px 16px;
      background-position:
        0 0,
        0 8px,
        8px -8px,
        -8px 0;
    }
    ${s('.media-bg-dark')} {
      background: #0d0d16;
    }
    ${s('.media-bg-light')} {
      background: #f3f4f6;
    }
    ${s('.media-audio-card')} {
      margin: 20px auto;
      padding: 16px;
      width: min(520px, calc(100% - 24px));
      background: ${colors.bgSurface};
      border: 1px solid #262640;
      border-radius: ${radii.md};
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    ${s('.media-audio-title')} {
      font-weight: 600;
      color: ${colors.textPrimary};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    ${s('.media-audio-card audio')} {
      width: 100%;
      display: block;
    }
    ${s('.media-video-stage')} {
      flex: 1;
      min-height: 0;
      padding: 12px;
      background: #090910;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: auto;
    }
    ${s('.media-video-stage video')} {
      max-width: 100%;
      max-height: 100%;
      border-radius: 4px;
      background: #000;
    }
  `;
}

function renderMediaDocumentStyles(s: ScopeSelector): string {
  return `
    ${s('.media-pdf-stage, .media-html-stage')} {
      flex: 1;
      min-height: 0;
      min-width: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    ${s('.media-pdf-frame, .media-html-frame')} {
      flex: 1;
      width: 100%;
      height: 100%;
      min-height: 0;
      border: 0;
      background: #ffffff;
    }
    ${s('.media-source-host')} {
      flex: 1;
      min-height: 0;
      min-width: 0;
      position: relative;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    ${s('.media-source-host > *')} {
      flex: 1;
      min-height: 0;
      width: 100%;
      height: 100%;
    }
    ${s('.media-html-source')} {
      margin: 0;
      padding: 12px 16px;
      flex: 1;
      min-height: 0;
      overflow: auto;
      font-family: ${fonts.mono};
      font-size: ${fonts.sizeXs};
      line-height: 1.5;
      color: ${colors.textPrimary};
      background: ${colors.bgBase};
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    ${s('.media-fallback-card')} {
      margin: 24px auto;
      padding: 20px;
      width: min(520px, calc(100% - 24px));
      background: ${colors.bgSurface};
      border: 1px solid #262640;
      border-radius: ${radii.md};
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    ${s('.media-fallback-title')} {
      font-weight: 600;
      font-size: ${fonts.sizeSm};
      color: ${colors.textPrimary};
      overflow-wrap: anywhere;
    }
    ${s('.media-fallback-message')} {
      color: ${colors.textSecondary};
      line-height: 1.5;
    }
    ${s('.media-fallback-actions')} {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-top: 4px;
    }
    ${s('.media-pane .error')} {
      margin: 12px;
      padding: 10px 12px;
      border-radius: ${radii.sm};
      background: ${colors.statusFail}1a;
      border: 1px solid ${colors.statusFail}55;
      color: ${colors.statusFail};
    }
    ${s('.media-pane .empty')} {
      margin: 16px;
      color: ${colors.textMuted};
    }
  `;
}

export function renderMediaPreviewPaneStyles(scopePrefix = ''): string {
  const s: ScopeSelector = (selector) =>
    selector
      .split(',')
      .map((part) => `${scopePrefix}${part.trim()}`)
      .join(', ');
  return renderMediaToolbarStyles(s) + renderMediaStageStyles(s) + renderMediaDocumentStyles(s);
}

export const mediaPreviewPaneStyles = css`
  ${unsafeCSS(renderMediaPreviewPaneStyles())}
`;
