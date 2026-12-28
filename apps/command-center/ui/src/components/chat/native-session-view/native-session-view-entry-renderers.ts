import { html, nothing } from 'lit';

import {
  dropTextLinkParts,
  type NativeCommandReceipt,
  type NativeSessionInfo,
  type NativeTurnUsage,
  type RunCreateParams,
} from '@farmslot/protocol';
import {
  classifyNativeUserMessage,
  interactiveCardKeys,
  nativeDeliveryLabel,
  nativeEntryPreview,
  nativeImplementableKey,
  nativeMessageCancelable,
  type NativeMessagePreview,
  nativeMessagePreview,
  nativeMessageShown,
  nativeMessageToggleLabel,
  nativePlanCopyLabel,
  nativePlanStepMark,
  type NativeTimelineEntry,
} from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { getState } from '../../../state.js';
import { copyTextToClipboard } from '../../../utils/clipboard.js';
import { chatViewHash } from '../../../utils/markdown.js';
import { openChatViewLink } from '../chat-session-link.js';
import { renderMessageAttachments } from '../native-attachments.js';
import { resolveThinkingOpenForMode } from '../native-display-mode.js';
import type { NativeInteractiveCardSubmitDetail } from '../native-interactive-card.js';
import { renderThinkingDrawer, renderTurnTelemetryPill } from '../native-session-streaming.js';

import { nativeMessagePathTargets } from './native-path-links-view.js';
import { chatSessionMentionsOf } from './native-session-mentions-controller.js';
import { canReply, startReply } from './native-session-view-composer-extras.js';
import { effectiveCardReceipt } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import {
  renderToolEntryContent,
  renderTurnChangesEntry,
} from './native-session-view-tool-plan-renderers.js';

export function renderMarkdownMessage(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  content: string,
) {
  let message = host.chatMessages.get(entry);
  if (message?.content !== content) {
    message = {
      id: `${entry.event.sessionId}:${entry.key}`,
      role: 'assistant',
      content,
      timestamp: entry.event.at,
    };
    host.chatMessages.set(entry, message);
  }
  return html`<chat-message
    .message=${message}
    ?fileLinks=${host.workspaceAllowed}
    .pathTargets=${nativeMessagePathTargets(host, entry, content)}
    .sessionMentions=${chatSessionMentionsOf(host)}
    .currentSession=${host.session}
    ?replyable=${canReply(host)}
    @chat-reply=${() => startReply(host, 'assistant', content)}
  ></chat-message>`;
}

/** `full` renders the whole text; a collapsed preview is always plain text. */
export function renderMessageBody(
  host: NativeSessionViewState,
  text: string,
  preview: NativeMessagePreview | undefined,
  key: string,
  full: (text: string) => unknown = (body) => html`<span class="body">${body}</span>`,
) {
  if (!preview) return full(text);
  const expanded = host.expandedMessages.has(key);
  return html`${expanded ? full(text) : html`<span class="body">${preview.text}</span>`}
    <button
      class="message-toggle"
      data-testid="native-message-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${(event: Event) => {
        const toggle = () => {
          const next = new Set(host.expandedMessages);
          if (!next.delete(key)) next.add(key);
          host.expandedMessages = next;
        };
        void host.toggleInPlace(event.currentTarget, expanded, toggle);
      }}
    >
      ${nativeMessageToggleLabel(preview, expanded)}
    </button>`;
}

/**
 * A checklist shows its steps while its turn runs, then folds to its progress unless the reader
 * watched it run. A proposed plan is a card: markdown, collapsed when long, with a copy action.
 */
export function renderPlanEntry(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  open: boolean,
) {
  const plan = entry.event.plan!;
  if (plan.kind === 'checklist') {
    return html`<details ?open=${open}>
      <summary>Plan · ${entry.text}</summary>
      ${plan.text ? html`<div class="text"><span class="body">${plan.text}</span></div>` : nothing}
      <ol class="plan-steps">
        ${plan.steps.map(
          (step) =>
            html`<li class=${step.status} data-mark=${nativePlanStepMark(step.status)}>
              ${step.text}
            </li>`,
        )}
      </ol>
    </details>`;
  }
  const copied = host.planCopy?.key === entry.key ? host.planCopy.copied : undefined;
  const compactImplementable =
    host.compact &&
    host.session &&
    nativeImplementableKey(host.session, host.rows, host.requests, Boolean(host.localCommand)) ===
      entry.key;
  return html`<span class="meta">Proposed plan</span>
    <div class="text">
      ${renderMessageBody(
        host,
        entry.text,
        nativeEntryPreview(entry),
        `plan:${entry.key}`,
        (text) => renderMarkdownMessage(host, entry, text),
      )}
    </div>
    <button
      class="plan-copy"
      data-testid="native-plan-copy"
      @click=${() =>
        copyTextToClipboard(plan.text).then(
          () => (host.planCopy = { key: entry.key, copied: true }),
          () => (host.planCopy = { key: entry.key, copied: false }),
        )}
    >
      ${nativePlanCopyLabel(copied)}
    </button>
    ${host.implementKey === entry.key
      ? html`<button
          class="plan-copy"
          data-testid="native-plan-implement"
          ?disabled=${host.busy || !host.connected}
          @click=${() => void host.implement(plan.text)}
        >
          Implement
        </button>`
      : compactImplementable
        ? html`<span class="meta" data-testid="native-plan-open-full-hint"
            >Open full to implement this plan.</span
          >`
        : nothing}`;
}

function renderAssistantContent(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  supersededCards: ReadonlySet<number> | undefined,
) {
  const cached = host.cachedAssistantSegments(entry);
  if (!cached.segments.some((segment) => segment.type === 'card')) {
    return renderMarkdownMessage(host, entry, entry.text);
  }
  const disabledReason = !host.connected
    ? 'Disconnected'
    : !host.canSend
      ? 'Session busy or unavailable'
      : '';
  const canDirectDispatch = host.connected && !host.worker;
  const appState = getState();
  const liveFleet = appState.fleet;
  const liveProjects = Object.keys(appState.projectDefaultBranches ?? {});
  const sessionScope = `${host.session?.executionNodeId ?? host.selectedNodeId}:${host.session?.id ?? entry.event.sessionId}`;
  const cardKeys = interactiveCardKeys(entry);
  return cached.segments.map((segment, segIndex) => {
    if (segment.type === 'markdown') {
      const message = cached.messages.get(segIndex)!;
      return html`<chat-message
        .message=${message}
        ?fileLinks=${host.workspaceAllowed}
        .pathTargets=${nativeMessagePathTargets(host, entry, message.content)}
        .sessionMentions=${chatSessionMentionsOf(host)}
        .currentSession=${host.session}
        ?replyable=${canReply(host)}
        @chat-reply=${() => startReply(host, 'assistant', message.content)}
      ></chat-message>`;
    }
    const cardKey = `${sessionScope}:${cardKeys[segment.index]}`;
    return html`<native-interactive-card
      data-card-key=${cardKey}
      .card=${segment.card}
      .cardKey=${cardKey}
      .receipt=${effectiveCardReceipt(host, cardKey)}
      .fleet=${liveFleet}
      .projects=${liveProjects}
      ?superseded=${supersededCards?.has(segment.index) ?? false}
      ?disabled=${!host.canSend}
      .disabledReason=${disabledReason}
      .modelCatalog=${host.executionPicker.catalog}
      .discoverModels=${!host.fixture}
      .onSubmitReply=${(detail: NativeInteractiveCardSubmitDetail) =>
        host.handleInteractiveCardSubmit(cardKey, detail)}
      .onDispatch=${canDirectDispatch
        ? (params: RunCreateParams) => host.handleInteractiveCardDispatch(cardKey, params)
        : undefined}
      @card-dismiss=${() => {
        host.recordCardReceipt(cardKey, { phase: 'dismissed' });
      }}
    ></native-interactive-card>`;
  });
}

function renderLinkedText(host: NativeSessionViewState, text: string) {
  return html`<span class="body"
    >${dropTextLinkParts(text).map((part) => {
      const hash = part.href && chatViewHash(part.href, gateway.gatewayUrl);
      return hash
        ? html`<a
            href=${hash}
            @click=${(event: MouseEvent) => openChatViewLink(event, host, hash, gateway.gatewayUrl)}
            >${part.text}</a
          >`
        : part.text;
    })}</span
  >`;
}

function renderMessageEntryContent(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  session: NativeSessionInfo,
  turnUsage: NativeTurnUsage | undefined,
  supersededCards: ReadonlySet<number> | undefined,
) {
  const origin = entry.kind === 'user' ? classifyNativeUserMessage(entry.text) : undefined;
  return html`${origin
      ? html`<span class="author-badge" data-testid="native-message-author">${origin.label}</span>`
      : html`<span class="meta"
          >${entry.kind === 'assistant' ? session.runner : entry.event.at}</span
        >`}
    <div class="text">
      ${entry.kind === 'user'
        ? renderMessageAttachments(entry.event.attachments, host.sentAttachmentPreviews)
        : nothing}
      ${entry.kind === 'assistant'
        ? renderAssistantContent(host, entry, supersededCards)
        : entry.text
          ? renderMessageBody(
              host,
              entry.text,
              nativeEntryPreview(entry),
              entry.event.commandId ?? String(entry.key),
              (text) => renderLinkedText(host, text),
            )
          : nothing}
    </div>
    ${origin && entry.text && canReply(host)
      ? html`<button
          type="button"
          class="message-reply"
          data-testid="native-message-reply"
          title="Reply to this message"
          @click=${() => {
            startReply(host, 'user', entry.text);
            if (host.replyTarget) host.replyTarget = { ...host.replyTarget, label: origin.name };
          }}
        >
          Reply
        </button>`
      : nothing}
    ${entry.event.type === 'error' && entry.event.data
      ? html`<details>
          <summary>Error details</summary>
          <pre>${JSON.stringify(entry.event.data, null, 2)}</pre>
        </details>`
      : nothing}
    ${entry.kind === 'assistant' || entry.kind === 'status'
      ? renderTurnTelemetryPill(turnUsage)
      : nothing}`;
}

export function renderTimelineEntry(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  session: NativeSessionInfo,
  hidden = false,
  planOpen = true,
  options?: {
    thinkingStreaming?: boolean;
    toolLive?: boolean;
    turnUsage?: NativeTurnUsage;
    supersededCards?: ReadonlySet<number>;
  },
) {
  const proposal = entry.event.plan?.kind === 'proposal';
  const thinkingStreaming = options?.thinkingStreaming ?? false;
  const turnUsage = options ? options.turnUsage : entry.usage;
  const highlighted = host.highlightedArtifactEntryKey === entry.key;
  let body: unknown = nothing;
  if (!hidden) {
    if (entry.kind === 'thinking') {
      body = renderThinkingDrawer({
        entry,
        streaming: thinkingStreaming,
        open: resolveThinkingOpenForMode(
          entry.key,
          thinkingStreaming,
          host.thinkingOpen,
          host.displayMode,
        ),
        onToggle: (key, nextOpen) => {
          host.thinkingOpen = new Map(host.thinkingOpen).set(key, nextOpen);
        },
      });
    } else if (entry.kind === 'tool') {
      body = renderToolEntryContent(host, entry, session, options?.toolLive);
    } else if (entry.kind === 'plan') {
      body = host.renderPlan(entry, planOpen);
    } else if (entry.kind === 'changes') {
      body = renderTurnChangesEntry(host, entry);
    } else if (entry.kind === 'compaction') {
      body = html`<div
        class="compaction-divider"
        role="separator"
        data-testid="native-compaction-divider"
        data-trigger=${entry.event.compaction?.trigger ?? 'auto'}
      >
        <span class="compaction-divider-label">${entry.text}</span>
      </div>`;
    } else {
      body = renderMessageEntryContent(host, entry, session, turnUsage, options?.supersededCards);
    }
  }
  const relay = entry.kind === 'user' && classifyNativeUserMessage(entry.text).kind !== 'operator';
  return html`<article
    class="${entry.kind}${relay ? ' relay' : ''}${proposal ? ' proposal' : ''}${highlighted
      ? ' artifact-highlight'
      : ''}"
    data-sequence=${entry.key}
    ?hidden=${hidden}
  >
    ${body}
  </article>`;
}

export function renderPendingLocalCommand(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  lastReceipt: NativeCommandReceipt | undefined,
) {
  if (!host.localCommand || nativeMessageShown(host.transcript.events, host.localCommand.commandId))
    return nothing;
  return html`<article class="user">
    <span class="author-badge">You · ${nativeDeliveryLabel(lastReceipt)}</span>
    <div class="text">
      ${renderMessageAttachments(host.localCommand.attachments, host.sentAttachmentPreviews)}
      ${host.localCommand.text
        ? renderMessageBody(
            host,
            host.localCommand.text,
            nativeMessagePreview(host.localCommand.text),
            host.localCommand.commandId,
          )
        : nothing}
    </div>
    ${nativeMessageCancelable(session, lastReceipt)
      ? html`<button
          class="message-toggle"
          data-testid="native-edit"
          ?disabled=${!host.connected || !host.inputAllowed || host.busy}
          @click=${() => host.editQueued()}
        >
          Edit
        </button>`
      : nothing}
  </article>`;
}
