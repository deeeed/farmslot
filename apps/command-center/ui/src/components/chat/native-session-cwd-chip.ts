import { css, html, nothing, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

export interface SessionCwdChipOptions {
  cwd?: string;
  homeDirectory?: string;
  copied?: boolean;
  onCopy?: () => void;
  testId?: string;
  compact?: boolean;
}

export interface WorkspaceCwdBadgeOptions {
  sessionCwd?: string;
  homeDirectory?: string;
  copied?: boolean;
  onCopy?: () => void;
}

function stripTrailingSlash(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length > 1 && trimmed.endsWith('/')) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

/**
 * Shorten an absolute working directory for compact headers:
 * replaces a known home directory (or POSIX `/Users/<user>` / `/home/<user>` prefix) with `~`
 * and collapses deep middle segments to keep the leaf context scannable.
 */
export function formatShortCwd(cwd: string, homeDirectory?: string): string {
  const normalized = stripTrailingSlash(cwd);
  if (!normalized) return '';

  let display = normalized;
  const home = homeDirectory ? stripTrailingSlash(homeDirectory) : '';
  if (home && home !== '/') {
    if (display === home) {
      return '~';
    }
    if (display.startsWith(`${home}/`)) {
      display = `~/${display.slice(home.length + 1)}`;
    }
  } else {
    const posixHome = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(display);
    if (posixHome) {
      display = posixHome[1] ? `~${posixHome[1]}` : '~';
    }
  }

  const isTilde = display.startsWith('~/');
  const rawBody = isTilde ? display.slice(2) : display.replace(/^\/+/, '');
  const parts = rawBody.split('/').filter(Boolean);
  if (parts.length <= 3) return display;

  const tail = parts.slice(-2).join('/');
  return isTilde ? `~/…/${tail}` : `…/${tail}`;
}

export function renderSessionCwdChip(opts: SessionCwdChipOptions) {
  const fullPath = opts.cwd?.trim() ?? '';
  if (!fullPath) return nothing;
  const shortPath = formatShortCwd(fullPath, opts.homeDirectory);
  const copied = Boolean(opts.copied);
  const testId = opts.testId ?? 'native-session-cwd-chip';
  return html`<button
    type="button"
    class="cwd-chip ${copied ? 'copied' : ''} ${opts.compact ? 'cwd-chip--compact' : ''}"
    data-testid=${testId}
    title=${fullPath}
    aria-label=${copied
      ? `Copied working directory ${fullPath}`
      : `Copy working directory ${fullPath}`}
    @click=${() => opts.onCopy?.()}
  >
    <span class="cwd-chip-path">${shortPath}</span>
    ${copied
      ? html`<span class="cwd-chip-feedback" data-testid="native-session-cwd-copied">Copied</span>`
      : nothing}
  </button>`;
}

export function renderWorkspaceCwdBadge(opts: WorkspaceCwdBadgeOptions) {
  const fullPath = opts.sessionCwd?.trim() ?? '';
  if (!fullPath) return nothing;
  const shortPath = formatShortCwd(fullPath, opts.homeDirectory);
  const copied = Boolean(opts.copied);
  return html`<div class="ws-cwd">
    <span class="ws-cwd-path" data-testid="workspace-cwd" title=${fullPath}>${shortPath}</span>
    <button
      type="button"
      class="ws-icon-btn ws-cwd-copy ${copied ? 'copied' : ''}"
      data-testid="workspace-copy-cwd"
      title=${`Copy workspace path: ${fullPath}`}
      aria-label=${copied ? `Copied workspace path ${fullPath}` : `Copy workspace path ${fullPath}`}
      @click=${() => opts.onCopy?.()}
    >
      ${copied ? 'Copied' : 'Copy'}
    </button>
  </div>`;
}

export const nativeSessionCwdChipStyles = css`
  .cwd-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 260px;
    padding: 3px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2d2d4a;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.3;
    cursor: pointer;
    min-width: 0;
  }
  .cwd-chip--compact {
    max-width: 180px;
    padding: 2px 7px;
  }
  .cwd-chip:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .cwd-chip.copied {
    border-color: rgba(34, 197, 94, 0.55);
    color: #22c55e;
  }
  .cwd-chip-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .cwd-chip-feedback {
    flex-shrink: 0;
    font-weight: 600;
    color: #22c55e;
  }
`;
