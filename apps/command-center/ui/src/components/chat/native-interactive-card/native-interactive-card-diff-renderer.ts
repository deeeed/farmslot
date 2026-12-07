import { html, nothing } from 'lit';

import type { InteractiveDiffCard, InteractiveDiffFile } from '@farmslot/protocol';

import {
  renderCardLinks,
  renderOpenTargetButton,
} from './native-interactive-card-shared-renderers.js';
import type { NativeInteractiveCardHost } from './native-interactive-card-types.js';

export function diffStatusCode(status?: InteractiveDiffFile['status']): string {
  switch (status) {
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'modified':
    default:
      return 'M';
  }
}

export function renderDiffSnippet(snippet: string) {
  const lines = snippet.split('\n');
  return html`<pre class="diff-snippet" data-testid="interactive-diff-snippet">
${lines.map((line) => {
      const cls = line.startsWith('@@')
        ? 'diff-line--hunk'
        : line.startsWith('+')
          ? 'diff-line--add'
          : line.startsWith('-')
            ? 'diff-line--del'
            : 'diff-line--ctx';
      return html`<span class=${cls}>${line} </span>`;
    })}</pre
  >`;
}

function renderDiffFileRow(host: NativeInteractiveCardHost, file: InteractiveDiffFile) {
  const hasSnippet = Boolean(file.snippet);
  const expanded = hasSnippet && host.expandedDiffPaths.has(file.path);
  const statusCls =
    file.status === 'added'
      ? 'diff-status--added'
      : file.status === 'deleted'
        ? 'diff-status--deleted'
        : '';

  return html`<div class="diff-file" data-testid="interactive-diff-file">
    ${hasSnippet
      ? html`<button
          type="button"
          class="diff-file-row diff-file-row--toggle"
          data-testid="interactive-diff-toggle"
          data-file-path=${file.path}
          aria-expanded=${String(expanded)}
          @click=${() => host.toggleDiffPath(file.path)}
        >
          <span class="diff-file-main">
            <span class="diff-status ${statusCls}">${diffStatusCode(file.status)}</span>
            <span class="diff-path">${file.path}</span>
          </span>
          <span class="diff-counts">
            <span class="stat-add">+${file.additions}</span>
            <span class="stat-del">-${file.deletions}</span>
            <span class="muted">${expanded ? '▾' : '▸'}</span>
          </span>
        </button>`
      : html`<div class="diff-file-row">
          <span class="diff-file-main">
            <span class="diff-status ${statusCls}">${diffStatusCode(file.status)}</span>
            <span class="diff-path">${file.path}</span>
          </span>
          <span class="diff-counts">
            <span class="stat-add">+${file.additions}</span>
            <span class="stat-del">-${file.deletions}</span>
          </span>
        </div>`}
    ${expanded && file.snippet ? renderDiffSnippet(file.snippet) : nothing}
  </div>`;
}

export function renderDiffCard(host: NativeInteractiveCardHost, card: InteractiveDiffCard) {
  const split = host._testFilter.split(card.files);
  return html`<section
    class="card"
    data-testid="native-interactive-card"
    data-card-kind="diff"
    data-card-phase="open"
    aria-label=${card.title}
  >
    <div class="header">
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill">Diff</span>
          <span class="diff-stat-pill" data-testid="interactive-diff-summary">
            <span>${card.summary.filesChanged} files</span>
            <span class="stat-add">+${card.summary.additions}</span>
            <span class="stat-del">-${card.summary.deletions}</span>
          </span>
          ${host._testFilter.renderControls(split.summary)}
        </div>
        <h4 class="title">${card.title}</h4>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
      </div>
    </div>
    <div class="diff-files" data-testid="interactive-diff-files">
      ${split.visible.map((file) => renderDiffFileRow(host, file))}
    </div>
    ${renderCardLinks(host, card, card.links)}
    <div class="footer">
      <div class="actions">
        ${renderOpenTargetButton(
          host,
          card,
          card.openTarget,
          'Open full diff',
          'interactive-diff-open',
        )}
        <button
          type="button"
          class="btn btn--ghost"
          data-testid="interactive-card-dismiss"
          @click=${() => host.dismiss(card)}
        >
          Dismiss
        </button>
      </div>
    </div>
  </section>`;
}
