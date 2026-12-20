// The header of a terminal pane: what it shows, its state, and its links.
import { html } from 'lit';

import '../shared/workspace-pin.js';

import { renderRunTitle } from '../shared/run-title.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import { type TerminalAttachPhase, terminalShowsLiveBadge } from './terminal-view-attach-model.js';
import type { TerminalChromeContext, TerminalMode } from './terminal-view-renderers.js';

function renderRunnerBadge(runner: string, model: string, agent: string) {
  return runner ? renderRunnerModelBadge({ runner, model, idle: !agent || agent === 'idle' }) : '';
}

function renderTerminalModeBadge(mode: TerminalMode, attachPhase: TerminalAttachPhase) {
  if (terminalShowsLiveBadge(mode, attachPhase)) {
    return html`<span class="badge mode-pty">LIVE</span>`;
  }
  if (mode === 'poll' && attachPhase === 'live') {
    return html`<span class="badge mode-poll">OBSERVE</span>`;
  }
  if (mode === 'pty' && attachPhase !== 'idle') {
    return html`<span class="badge mode-connecting">ATTACH</span>`;
  }
  return '';
}

export function renderTerminalHeader(ctx: TerminalChromeContext) {
  return html`
    <div class="header" @click=${ctx.onHeaderClick}>
      <span class="slot-id">${ctx.targetLabel}</span>
      ${ctx.slotTerminal ? html`<span class="badge mode-poll">SLOT TERMINAL</span>` : ''}
      ${ctx.isWorkerTarget ? html`<span class="badge mode-pty">worker</span>` : ''}
      ${!ctx.isWorkerTarget && ctx.lifecycle
        ? html` <span class="badge ${ctx.lifecycle}">${ctx.lifecycle}</span> `
        : ''}
      ${renderRunnerBadge(ctx.runner, ctx.model, ctx.agent)}
      ${renderTerminalModeBadge(ctx.mode, ctx.attachPhase)}
      ${ctx.agent && ctx.agent !== ctx.lifecycle
        ? html`<span class="agent-state">${ctx.agent}</span>`
        : ''}
      ${ctx.summary ? html`${renderRunTitle({ summary: ctx.summary }, 'task-summary')}` : ''}
      <span style="flex:1"></span>
      ${ctx.mode === 'pty' && !ctx.nativeContent
        ? html`<kbd class="key-hint" title="Shift+Esc leaves the terminal; press it again to return"
            >Shift+Esc</kbd
          >`
        : ''}
      ${!ctx.isWorkerTarget && (ctx.slotId || ctx.runId)
        ? html`
            <workspace-pin .slotId=${ctx.slotId} .runId=${ctx.runId}></workspace-pin>
            <a
              class="slot-link"
              href=${ctx.slotId ? `#slot/${ctx.slotId}` : `#run/${encodeURIComponent(ctx.runId)}`}
              @click=${(event: Event) => event.stopPropagation()}
              title="Open workspace"
              >&#x2197;</a
            >
            ${!ctx.slotId
              ? html`<a
                  class="slot-link"
                  data-testid="open-in-sessions"
                  href=${`#terminal?run=${encodeURIComponent(ctx.runId)}`}
                  @click=${(event: Event) => event.stopPropagation()}
                  title="Open in Sessions"
                  >Sessions</a
                >`
              : ''}
          `
        : ''}
      ${ctx.hasTarget
        ? html`<button
            class="slot-link close"
            type="button"
            @click=${ctx.onCloseClick}
            title="Close terminal view"
          >
            ×
          </button>`
        : ''}
    </div>
  `;
}
