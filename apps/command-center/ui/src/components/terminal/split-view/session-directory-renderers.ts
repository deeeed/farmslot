// The `#sessions` rail directory: one compact row per session, laid out four distinct ways.
import { html, nothing, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  formatPrStackBadge,
  formatPrStackTooltip,
  formatSecondaryReposBadge,
  formatSecondaryReposTooltip,
  resolveNativeSessionRepos,
  type SessionControlPlaneGroup,
  type SessionGroupMode,
  type SessionRollup,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { defaultNativeSessionPinLabel } from '../../../utils/pinned-slots.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import { renderLiveSubagents } from '../../shared/live-subagents.js';
import { renderObservableWork } from '../../shared/observable-work-strip.js';
import { renderTerminalGlyph } from '../../shared/terminal-icon.js';
import {
  encodeNativePaneKey,
  nativeSessionHref,
  type NativeSessionPaneRef,
  sameNativeSessionPane,
} from '../split-view-model.js';

import {
  closeWorkerPane,
  openWorkerPane,
  removeWatchEntry,
  toggleFoldedDirKey,
  toggleNativePane,
  toggleWorkerWatch,
} from './pane-actions-controller.js';
import { renderSessionTintPicker } from './pane-arrange.js';
import type {
  ChatDirectorySource,
  DirectoryEntry,
  SessionDirectory,
  TmuxDirectorySource,
} from './session-directory-model.js';
import { cwdFolder, nativeSessionIdentity, tmuxTintKey } from './session-identity.js';
import {
  attentionTone,
  renderAttentionBadge,
  renderEndSessionButton,
  renderTmuxLinkActions,
} from './session-row-renderers.js';
import { sessionTintStyle } from './session-tint.js';
import { sessionRollupText } from './session-tree-renderers.js';
import type { TerminalSplitViewHost } from './types.js';

type Node = SessionTreeNode<DirectoryEntry>;
type Group = SessionControlPlaneGroup<DirectoryEntry>;

interface RowBadge {
  text: string;
  tooltip: string;
  testId: string;
  tone: 'multi-repo' | 'pr-stack';
}

/** Extra cells a layout adds to the shared row: a chevron before it, pills/badges after the title. */
interface RowSlots {
  lead?: TemplateResult | typeof nothing;
  pill?: string;
  badges?: readonly RowBadge[];
  rollup?: SessionRollup;
}

function renderRowBadges(badges: readonly RowBadge[] | undefined) {
  if (!badges?.length) return nothing;
  return badges.map(
    (badge) =>
      html`<span
        class="dir-badge ${badge.tone}"
        data-testid=${badge.testId}
        aria-label=${badge.tooltip}
        data-tooltip=${badge.tooltip}
        data-tooltip-pos="bottom"
        >${badge.text}</span
      >`,
  );
}

function entryRowBadges(entry: DirectoryEntry, mode: SessionGroupMode): RowBadge[] {
  const badges: RowBadge[] = [];
  const extra = entry.secondaryRepos?.map((repo) => ({ repo }));
  const { primaryRepo, secondaryRepos: derivedSecondary } = resolveNativeSessionRepos(
    entry.workLinks,
    entry.cwdGit,
    extra,
  );
  const secondaryRepos = entry.secondaryRepos?.length ? entry.secondaryRepos : derivedSecondary;
  const secondaryCount = Math.max(entry.secondaryRepoCount ?? 0, secondaryRepos.length);
  if (secondaryCount > 0 && mode !== 'flat') {
    badges.push({
      text: formatSecondaryReposBadge(secondaryCount),
      tooltip: formatSecondaryReposTooltip(primaryRepo, secondaryRepos, secondaryCount),
      testId: 'session-multi-repo-pill',
      tone: 'multi-repo',
    });
  }
  const prs = entry.workLinks?.prs ?? [];
  const totalPrCount = Math.max(entry.prCount ?? 0, prs.length);
  if (mode === 'work' && totalPrCount > 1) {
    badges.push({
      text: formatPrStackBadge(totalPrCount),
      tooltip: formatPrStackTooltip(prs, totalPrCount),
      testId: 'session-pr-stack-pill',
      tone: 'pr-stack',
    });
  }
  return badges;
}

function renderRollup(rollup: SessionRollup | undefined) {
  if (!rollup) return nothing;
  const children = rollup.total - 1;
  const tooltip = `${children} ${children === 1 ? 'lane' : 'lanes'} · ${sessionRollupText(rollup)}`;
  return html`<span
    class="dir-rollup ${rollup.attention ? 'attention' : ''}"
    data-testid="session-tree-rollup"
    aria-label=${tooltip}
    data-tooltip=${tooltip}
    data-tooltip-pos="bottom"
    >${rollup.active}/${rollup.total}</span
  >`;
}

function tintFor(host: TerminalSplitViewHost, key: string) {
  const tint = host._sessionTints[key];
  return { attr: tint ?? nothing, style: sessionTintStyle(tint) };
}

function renderChatRow(
  host: TerminalSplitViewHost,
  entry: DirectoryEntry,
  source: ChatDirectorySource,
  slots: RowSlots,
) {
  const { session, attention, cue } = source;
  const identity = nativeSessionIdentity(session);
  const pinLabel = defaultNativeSessionPinLabel(session);
  const paneRef: NativeSessionPaneRef = {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    label: pinLabel,
  };
  const tiled = host._selectedNativeSessions.some((item) => sameNativeSessionPane(item, paneRef));
  const tintKey = encodeNativePaneKey(paneRef);
  const tint = tintFor(host, tintKey);
  const live = entry.state !== 'closed' && entry.state !== 'failed';
  return html`<div
    class="dir-row ${tiled ? 'tiled' : ''} ${live ? '' : 'closed'}"
    data-native-session=${session.id}
    data-session-tint=${tint.attr}
    style=${tint.style}
  >
    ${slots.lead ?? nothing}
    <button
      type="button"
      class="dir-row-main"
      data-watch-native=${session.id}
      aria-pressed=${tiled ? 'true' : 'false'}
      @click=${() => toggleNativePane(host, paneRef)}
    >
      <span class="dir-dot ${attentionTone(attention)}" aria-hidden="true"></span>
      <span
        class="dir-row-title"
        title=${`${identity.name} · ${session.executionNodeId} · ${session.cwd} (${tiled ? 'click to hide pane' : 'click to tile inline'})`}
        ><span class="session-name" data-testid="session-card-name">${identity.name}</span></span
      >
      ${renderRollup(slots.rollup)} ${renderAttentionBadge(attention)}
      ${slots.pill ? html`<span class="dir-pill">${slots.pill}</span>` : nothing}
      ${renderRowBadges(slots.badges)}
      <span
        class="dir-kind dir-kind-icon chat"
        role="img"
        aria-label="Native chat session"
        data-tooltip="Native chat session"
        data-tooltip-pos="bottom-start"
        >${renderChatGlyph(11)}</span
      >
      <span class="dir-row-meta">${session.executionNodeId}</span>
    </button>
    <span class="dir-row-actions">
      <workspace-pin
        compact
        tooltipPos="bottom-end"
        .nativeSessionId=${session.id}
        .executionNodeId=${session.executionNodeId}
        .workspaceScope=${getResourceWorkspaceKey() ?? ''}
        .label=${pinLabel}
      ></workspace-pin>
      <a
        class="dir-action"
        href=${nativeSessionHref(session)}
        aria-label="Open full conversation"
        data-tooltip="Open full conversation"
        data-tooltip-pos="bottom-end"
        >Open</a
      >
      ${renderSessionTintPicker(host, tintKey, identity.name, 'card')}
    </span>
    ${cue
      ? html`<span class="dir-row-cue" data-testid="session-match-cue" title=${cue}>${cue}</span>`
      : nothing}
    ${live
      ? renderObservableWork(session.observableWork, {
          facts: { prs: session.workLinks?.prs, journalBytes: session.journalBytes },
        })
      : nothing}
    ${renderLiveSubagents(session, 'sessions')}
  </div>`;
}

function renderTmuxRow(host: TerminalSplitViewHost, source: TmuxDirectorySource, slots: RowSlots) {
  const { ref, title, description, worker, watchEntry, attention, open } = source;
  const tintKey = tmuxTintKey(ref);
  const tint = tintFor(host, tintKey);
  const folder = cwdFolder(worker?.cwd);
  return html`<div
    class="dir-row ${open ? 'tiled' : ''} ${worker ? '' : 'closed'}"
    data-session=${ref.session}
    data-session-tint=${tint.attr}
    style=${tint.style}
  >
    ${slots.lead ?? nothing}
    <button
      type="button"
      class="dir-row-main"
      aria-pressed=${open ? 'true' : 'false'}
      @click=${() => (open ? closeWorkerPane(host, open) : openWorkerPane(host, ref))}
    >
      <span class="dir-dot ${attentionTone(attention)}" aria-hidden="true"></span>
      <span
        class="dir-row-title"
        title=${`${description} (${open ? 'click to hide terminal' : 'click to open terminal'})`}
        ><span class="session-name">${title}</span></span
      >
      ${source.windowCount > 1
        ? html`<span class="dir-pill" aria-label=${`${source.windowCount} windows`}
            >${source.windowCount} windows</span
          >`
        : nothing}
      ${renderAttentionBadge(attention)}
      ${slots.pill ? html`<span class="dir-pill">${slots.pill}</span>` : nothing}
      ${renderRowBadges(slots.badges)}
      <span
        class="dir-kind dir-kind-icon tmux"
        role="img"
        aria-label="CLI terminal (tmux) session"
        data-tooltip="CLI terminal (tmux) session"
        data-tooltip-pos="bottom-start"
        >${renderTerminalGlyph(11)}</span
      >
      <span class="dir-row-meta">${ref.nodeId}${folder ? ` · ${folder}` : ''}</span>
    </button>
    <span class="dir-row-actions">
      <button
        type="button"
        class="dir-action ${watchEntry ? 'pinned' : ''}"
        aria-pressed=${watchEntry ? 'true' : 'false'}
        aria-label=${watchEntry ? 'Remove from watchlist' : 'Add to watchlist'}
        data-tooltip=${watchEntry ? 'Remove from watchlist' : 'Add to watchlist'}
        data-tooltip-pos="bottom-end"
        @click=${() =>
          watchEntry
            ? removeWatchEntry(host, watchEntry)
            : worker && toggleWorkerWatch(host, worker)}
      >
        ${watchEntry ? '★' : '☆'}
      </button>
      ${worker?.linkedSlotId || worker?.linkedRunId
        ? renderTmuxLinkActions(host, worker)
        : renderEndSessionButton(host, ref, worker)}
      ${renderSessionTintPicker(host, tintKey, title, 'card')}
    </span>
  </div>`;
}

export function renderDirectoryRow(
  host: TerminalSplitViewHost,
  entry: DirectoryEntry,
  slots: RowSlots = {},
) {
  return entry.source.kind === 'chat'
    ? renderChatRow(host, entry, entry.source, slots)
    : renderTmuxRow(host, entry.source, slots);
}

function renderTreeNode(host: TerminalSplitViewHost, node: Node): TemplateResult {
  const hasChildren = node.children.length > 0;
  const foldKey = `node:${node.key}`;
  const folded = hasChildren && host._foldedDirKeys.has(foldKey);
  const name = node.session.name ?? node.key;
  const lead = hasChildren
    ? html`<button
        type="button"
        class="dir-chevron"
        aria-expanded=${folded ? 'false' : 'true'}
        aria-label=${`${folded ? 'Show' : 'Hide'} lanes under ${name}`}
        data-tooltip=${`${folded ? 'Show' : 'Hide'} child lanes`}
        data-tooltip-pos="bottom-start"
        data-testid="session-tree-toggle"
        @click=${() => toggleFoldedDirKey(host, foldKey)}
      >
        ${folded ? '▸' : '▾'}
      </button>`
    : html`<span class="dir-chevron spacer" aria-hidden="true"></span>`;
  return html`<div
    class="dir-tree-node"
    data-session-key=${node.key}
    data-session-depth=${node.depth}
    data-promoted-from=${node.promotedFrom ?? nothing}
  >
    ${renderDirectoryRow(host, node.session, {
      lead,
      badges: entryRowBadges(node.session, 'hierarchy'),
      ...(hasChildren ? { rollup: node.rollup } : {}),
    })}
    ${hasChildren && !folded
      ? html`<div class="dir-tree-children">
          ${repeat(
            node.children,
            (child) => child.key,
            (child) => renderTreeNode(host, child),
          )}
        </div>`
      : nothing}
  </div>`;
}

function renderTree(host: TerminalSplitViewHost, nodes: readonly Node[]) {
  return html`<div class="dir-tree">
    ${repeat(
      nodes,
      (node) => node.key,
      (node) => renderTreeNode(host, node),
    )}
  </div>`;
}

function repoPill(entry: DirectoryEntry): string | undefined {
  return entry.workLinks?.branch;
}

function workPill(entry: DirectoryEntry): string | undefined {
  const extra = entry.secondaryRepos?.map((repo) => ({ repo }));
  const repo = resolveNativeSessionRepos(entry.workLinks, entry.cwdGit, extra).primaryRepo;
  return repo ? (repo.split('/').at(-1) ?? repo) : undefined;
}

function renderGroupCard(host: TerminalSplitViewHost, group: Group, mode: 'project' | 'work') {
  const foldKey = `group:${mode}:${group.key}`;
  const folded = host._foldedDirKeys.has(foldKey);
  const { rollup } = group;
  const count =
    mode === 'project'
      ? `${rollup.total} ${rollup.total === 1 ? 'session' : 'sessions'}`
      : `${rollup.active}/${rollup.total} active`;
  const pill = mode === 'project' ? repoPill : workPill;
  return html`<section
    class="dir-group ${group.key === 'none' ? 'unlinked' : ''}"
    data-session-group=${group.key}
  >
    <button
      type="button"
      class="dir-group-head"
      aria-expanded=${folded ? 'false' : 'true'}
      data-tooltip=${`${group.label} · ${sessionRollupText(rollup)}`}
      data-tooltip-pos="bottom-start"
      @click=${() => toggleFoldedDirKey(host, foldKey)}
    >
      <span class="dir-chevron" aria-hidden="true">${folded ? '▸' : '▾'}</span>
      <span class="dir-group-name">${group.label}</span>
      ${rollup.attention
        ? html`<span class="dir-badge needs-input">${rollup.attention} need input</span>`
        : nothing}
      <span class="dir-count">${count}</span>
    </button>
    ${folded
      ? nothing
      : html`<div class="dir-group-body">
          ${repeat(
            group.nodes,
            (node) => node.key,
            (node) => {
              const text = pill(node.session);
              const badges = entryRowBadges(node.session, mode);
              return renderDirectoryRow(host, node.session, {
                ...(text ? { pill: text } : {}),
                ...(badges.length ? { badges } : {}),
              });
            },
          )}
        </div>`}
  </section>`;
}

function renderFlat(host: TerminalSplitViewHost, nodes: readonly Node[]) {
  return html`<div class="dir-flat">
    ${repeat(
      nodes,
      (node) => node.key,
      (node) => renderDirectoryRow(host, node.session),
    )}
  </div>`;
}

/** Tree nests lanes; Repo and PR / Work fold into group cards; Flat is one dense list. */
export function renderSessionDirectory(host: TerminalSplitViewHost, directory: SessionDirectory) {
  const { view } = directory;
  const body =
    view.mode === 'project' || view.mode === 'work'
      ? repeat(
          view.groups,
          (group) => group.key,
          (group) => renderGroupCard(host, group, view.mode === 'work' ? 'work' : 'project'),
        )
      : view.mode === 'flat'
        ? renderFlat(host, view.groups[0]?.nodes ?? [])
        : renderTree(host, view.groups[0]?.nodes ?? []);
  return html`<div class="dir-view" data-dir-view=${view.mode}>${body}</div>`;
}
