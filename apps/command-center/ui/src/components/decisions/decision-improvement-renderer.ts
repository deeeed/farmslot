// The improvement proposal card: its analysis state, diffs, and the chat that revises them.
import { html, nothing } from 'lit';

import type { ImprovementDiffPayload, ImprovementFileChange } from '@farmslot/protocol';
import { createTextDiff } from '@farmslot/protocol/client-cache';

import '../diff-viewer/diff-review.js';

import { formatDiffFileCount } from '../../utils/diff-test-filter.js';
import type { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

export interface ImprovementCardContext {
  payload: ImprovementDiffPayload | undefined;
  /** In a list: why, without the diffs and the chat that revises them. */
  summary: boolean;
  testFilter: DiffTestFilterController;
  canAct: boolean;
  chatInput: string;
  chatResponse: string | undefined;
  sending: boolean;
  toast: string | undefined;
  onChatInput(value: string): void;
  onChatSend(): void;
}

function toUnifiedDiff(change: ImprovementFileChange): string {
  return createTextDiff(change.filePath, change.filePath, change.before, change.after);
}

export function renderImprovementCard(card: ImprovementCardContext) {
  const raw = card.payload;
  if (!raw || raw.kind !== 'improvement') return nothing;

  // Lifecycle states added with combined-learnings landing — surface them as
  // dedicated cards so silent skips are visible.
  const status = raw.analysisStatus;
  if (status === 'analyzing') {
    return html`<div class="improvement-rationale">
      Analyzing combined learnings… typically 1-3 minutes. The card will update with proposed
      changes (or a "no changes" notice) when the LLM finishes.
    </div>`;
  }
  if (status === 'no-content') {
    return html`<div class="improvement-rationale">
      ${raw.rationale ||
      'No learnings.md content was found, so the improvement engine has nothing to analyze.'}
    </div>`;
  }
  if (status === 'no-changes') {
    return html`<div class="improvement-rationale">
      No template changes proposed. ${raw.rationale ?? ''}
    </div>`;
  }
  if (status === 'error') {
    return html`<div class="improvement-rationale" style="border-left-color:#ff4444;">
      Improvement analysis failed: ${raw.analysisError ?? raw.rationale}
    </div>`;
  }

  const rationale = raw.rationale
    ? html`<div class="improvement-rationale">${raw.rationale}</div>`
    : nothing;
  if (card.summary) return rationale;

  const { chatInput, chatResponse, toast, sending: isSending } = card;
  // Proposals carry before/after text, not line counts; the split only needs paths.
  const changeSplit = card.testFilter.split(
    raw.proposedChanges.map((change) => ({
      path: change.filePath,
      additions: 0,
      deletions: 0,
      change,
    })),
  );

  return html`
    ${rationale}

    <div class="improvement-chat">
      <div class="chat-row">
        <input
          class="chat-input"
          type="text"
          placeholder="Ask about these changes..."
          .value=${chatInput}
          @input=${(e: InputEvent) => {
            card.onChatInput((e.target as HTMLInputElement).value);
          }}
          @keydown=${(e: KeyboardEvent) => {
            if (e.key === 'Enter' && !isSending) card.onChatSend();
          }}
        />
        <button
          class="chat-send-btn"
          ?disabled=${!card.canAct || isSending || !chatInput.trim()}
          @click=${() => card.onChatSend()}
        >
          ${isSending ? '...' : 'Send'}
        </button>
      </div>
      ${chatResponse ? html`<div class="chat-response">${chatResponse}</div>` : nothing}
    </div>

    <div class="improvement-diff-count">
      ${formatDiffFileCount(changeSplit)} file${raw.proposedChanges.length !== 1 ? 's' : ''}
      ${card.testFilter.renderControls(changeSplit.summary)}
    </div>

    ${changeSplit.visible.map(
      ({ change }) => html`
        <div class="improvement-diff">
          <diff-review .diff=${toUnifiedDiff(change)} .filename=${change.filePath}></diff-review>
        </div>
      `,
    )}
    ${raw.learningContent
      ? html`
          <details class="improvement-learning">
            <summary>Learning content</summary>
            <div class="improvement-learning-body">${raw.learningContent}</div>
          </details>
        `
      : nothing}
    ${toast
      ? html`
          <div class="apply-toast ${toast.startsWith('ok:') ? 'ok' : 'fail'}">
            ${toast.slice(3)}
          </div>
        `
      : nothing}
  `;
}
