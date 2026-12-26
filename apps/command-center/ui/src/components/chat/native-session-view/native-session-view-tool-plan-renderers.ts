import { html, nothing } from 'lit';

import {
  nativeFileRestoreAction,
  type NativeSessionInfo,
  type NativeSessionTool,
} from '@farmslot/protocol';
import {
  nativeCommandText,
  type NativeTimelineEntry,
  nativeToolDiffText,
  nativeToolDisclosureKey,
} from '@farmslot/protocol/client-cache';

import '../native-file-restore.js';

import type { ChatOpenDiffDetail } from '../chat-open-events.js';
import { resolveToolExpandedForMode } from '../native-display-mode.js';
import {
  isToolEntryInProgress,
  nativeToolLiveTail,
  renderToolInlineDiffs,
  renderToolTail,
  summarizeToolDiffs,
} from '../native-session-streaming.js';

import { showChangedSession } from './native-session-view-action-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** Whether a view around the chat shows the file's changes. */
function openedElsewhere(event: MouseEvent, path: string): boolean {
  return !event.currentTarget?.dispatchEvent(
    new CustomEvent<ChatOpenDiffDetail>('chat-open-diff', {
      detail: { path, otherPane: event.altKey },
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
}

/** What a turn changed in the working tree; each file opens its diff between the turn's checkpoints. */
export function renderTurnChangesEntry(host: NativeSessionViewState, entry: NativeTimelineEntry) {
  const changes = entry.event.changes!;
  if (!changes.files.length) return html`<span class="meta">${entry.text}</span>`;
  const action = host.worker
    ? undefined
    : nativeFileRestoreAction(entry.event, host.session, host.catalog);
  const restore = action
    ? html`<native-file-restore
        .action=${action}
        .session=${host.session}
        .api=${host.api}
        ?disabled=${!host.connected}
        .onRestored=${(session: NativeSessionInfo) => showChangedSession(host, session)}
      ></native-file-restore>`
    : nothing;
  // An undo is offered at once; a turn's restore waits inside its list of files.
  const undo = entry.event.type === 'files.restored';
  const split = host.testFilter.split(
    changes.files.map((file) => ({
      file,
      path: file.path,
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    })),
  );
  return html`<details>
      <summary>${entry.text}</summary>
      ${host.testFilter.renderControls(split.summary)}
      <ul class="turn-files">
        ${split.visible.map(({ file }) => {
          const key = `${entry.event.sequence}:${file.path}`;
          const opened = host.openTurnFiles.has(key);
          const fetched = host.turnDiffs.get(key);
          const statusLabel =
            file.status === 'added' ? 'Added' : file.status === 'deleted' ? 'Deleted' : 'Changed';
          return html`<li>
            <button
              class="turn-file"
              data-testid="native-turn-file"
              aria-expanded=${opened ? 'true' : 'false'}
              @click=${(event: MouseEvent) => {
                if (!opened && openedElsewhere(event, file.path)) return;
                void host.toggleInPlace(event.currentTarget, opened, () =>
                  host.toggleTurnDiff(entry.event.sequence, file.path),
                );
              }}
            >
              ${statusLabel} ${file.path}
              ${file.additions === undefined
                ? nothing
                : html`<span class="meta">+${file.additions} −${file.deletions}</span>`}
            </button>
            ${!opened
              ? nothing
              : fetched?.diff
                ? html`<pierre-diff-view
                    .filename=${file.path}
                    .diff=${fetched.diff}
                  ></pierre-diff-view>`
                : html`<p class="meta">
                    ${fetched?.error ??
                    (fetched?.diff === ''
                      ? 'No text changes (a binary or mode change).'
                      : 'Loading…')}
                  </p>`}
          </li>`;
        })}
      </ul>
      ${undo ? nothing : restore}
    </details>
    ${undo ? restore : nothing}`;
}

/** A command shows what it ran and its last lines, its raw input and output one tap away. */
function renderToolBody(
  host: NativeSessionViewState,
  tool: NativeSessionTool | undefined,
  options?: { skipDiffs?: boolean; skipCommand?: boolean },
) {
  const raw = html`<pre>
${JSON.stringify(
      {
        ...(tool?.input !== undefined ? { input: tool.input } : {}),
        ...(tool?.output !== undefined ? { output: tool.output } : {}),
      },
      null,
      2,
    )}</pre
  >`;
  const command = options?.skipCommand ? undefined : nativeCommandText(tool);
  const diffs = host.testFilter.split(
    (tool?.diffs ?? []).map((diff) => ({ diff, path: diff.path, additions: 0, deletions: 0 })),
  );
  const changes =
    !options?.skipDiffs && tool?.diffs?.length
      ? html`<section data-testid="native-tool-diffs">
          ${host.testFilter.renderControls(diffs.summary)}
          ${diffs.visible.map(
            ({ diff }) =>
              html`<pierre-diff-view
                .filename=${diff.path}
                .diff=${nativeToolDiffText(diff)}
              ></pierre-diff-view>`,
          )}
        </section>`
      : nothing;
  return command
    ? html`<pre>${command}</pre>
        ${changes}
        <details>
          <summary>Raw input and output</summary>
          ${raw}
        </details>`
    : html`${changes}${raw}`;
}

function handleToolToggle(
  host: NativeSessionViewState,
  entryKey: number,
  details: HTMLDetailsElement,
): void {
  const key = nativeToolDisclosureKey(entryKey);
  if (host.displayMode === 'verbose') {
    const currentlyOpen = !host.collapsedVerboseTools.has(key);
    if (details.open === currentlyOpen) return;
    const next = new Set(host.collapsedVerboseTools);
    if (details.open) next.delete(key);
    else next.add(key);
    host.collapsedVerboseTools = next;
    return;
  }
  if (details.open === host.expandedMessages.has(key)) return;
  const next = new Set(host.expandedMessages);
  if (details.open) next.add(key);
  else next.delete(key);
  host.expandedMessages = next;
}

export function renderToolEntryContent(
  host: NativeSessionViewState,
  entry: NativeTimelineEntry,
  session: NativeSessionInfo,
  toolLiveOption: boolean | undefined,
) {
  const unfinishedTool = isToolEntryInProgress(entry);
  const toolLive =
    unfinishedTool &&
    (toolLiveOption !== undefined
      ? toolLiveOption
      : !['closed', 'failed', 'idle'].includes(session.state));
  const toolTail = unfinishedTool
    ? nativeToolLiveTail(entry.event.tool, { live: toolLive })
    : undefined;
  const diffSummary = summarizeToolDiffs(entry.event.tool?.diffs);
  const toolExpanded = resolveToolExpandedForMode(
    entry.key,
    host.displayMode,
    host.expandedMessages,
    host.collapsedVerboseTools,
  );
  const statusText =
    entry.event.type === 'tool.started'
      ? toolLive
        ? 'Started'
        : 'Stopped'
      : (entry.event.tool?.status ?? 'Finished');
  return html`<details
      .open=${toolExpanded}
      @toggle=${(event: Event) =>
        handleToolToggle(host, entry.key, event.currentTarget as HTMLDetailsElement)}
    >
      <summary>
        ${entry.text} ·
        ${statusText}${diffSummary
          ? html`<span class="tool-diff-stats">${diffSummary.label}</span>`
          : nothing}
      </summary>
      ${toolExpanded
        ? renderToolBody(host, entry.event.tool, {
            skipDiffs: Boolean(diffSummary),
            skipCommand: Boolean(toolTail),
          })
        : nothing}
    </details>
    ${toolTail ? renderToolTail(toolTail, toolLive) : nothing}
    ${diffSummary
      ? renderToolInlineDiffs({
          entryKey: entry.key,
          tool: entry.event.tool,
          summary: diffSummary,
          testFilter: host.testFilter,
          diffExpanded: host.expandedToolDiffs.has(entry.key),
          onToggleDiff: (key) => {
            const next = new Set(host.expandedToolDiffs);
            if (!next.delete(key)) next.add(key);
            host.expandedToolDiffs = next;
          },
        })
      : nothing}`;
}
