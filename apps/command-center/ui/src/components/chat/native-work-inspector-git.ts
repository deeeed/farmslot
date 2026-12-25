import { html, nothing, type TemplateResult } from 'lit';

import {
  NATIVE_SESSION_WORK_DIRTY_FILES,
  type NativeSessionInfo,
  nativeSessionPrKey,
  type NativeWorkspaceChangesResult,
  parseWorkbenchRowKey,
  sessionDropCountLabel,
  type SlotStatus,
  summarizeDiffKinds,
  WORKBENCH_POSITION_VIEW,
  type WorkPanelTab,
} from '@farmslot/protocol';
import {
  freeProjectSlot,
  WORK_PR_CI,
  workBranch,
  workDirtyWord,
  workGitView,
  type WorkPrEvidence,
  workPrEvidence,
  type WorkSlotTarget,
  workSlotTarget,
} from '@farmslot/protocol/native-session-models';

import { buildHash } from '../../utils/url-state.js';
import type { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';

import { workspaceFields, type WorkspaceTab } from './native-workspace/workspace-effects.js';
import type { LinkedWorkItem } from './native-linked-work-bar.js';
import { card, itemLink, type WorkInspectorData } from './native-work-inspector-tabs.js';

// The Git & PRs tab: the worktree and its files, the way into a project slot, and the linked PRs
// with the proof and Drops of each.

export interface WorkGitTabData extends WorkInspectorData {
  /** What changed in the session's folder, by paths its workspace opens. */
  changes?: NativeWorkspaceChangesResult;
  slots?: readonly SlotStatus[];
  slotsFailed?: boolean;
  testFilter: Pick<DiffTestFilterController, 'hides' | 'matcher' | 'renderControls'>;
}

/** Drops named under a PR; the Proofs tab lists all of them. */
const PR_DROPS_SHOWN = 3;

/** The chat's Workspace on its changes, its files or the diff of one file. */
export function workspaceHref(
  { id, executionNodeId }: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  { file = '', tab = 'changes' }: { file?: string; tab?: WorkspaceTab } = {},
): string {
  const params = new URLSearchParams({ sessionId: id, executionNodeId });
  WORKBENCH_POSITION_VIEW.write(params, 'side');
  workspaceFields.tab.write(params, tab);
  workspaceFields.file.write(params, file);
  return buildHash('native', params);
}

const slotHref = (slotId: string) => `#slot/${encodeURIComponent(slotId)}`;

/**
 * A PR continues in Dispatch, which offers the project's free slots and starts nothing before the
 * operator does. No flow takes a branch without a PR, so there a free slot itself opens.
 */
export function slotAction(
  target: WorkSlotTarget,
  slots: readonly SlotStatus[] | undefined,
  failed = false,
): { href?: string; label: string; hint?: string } {
  if (target.kind === 'slot')
    return { href: slotHref(target.slotId), label: `Open slot ${target.slotId}` };
  const { project, pr, branch } = target;
  const label = 'Open in project slot';
  if (pr) {
    const ticket = `${pr.repo}#${pr.number}`;
    const params = new URLSearchParams({ flow: 'pr-complete', ticket, project });
    const hint = `Dispatch opens with ${ticket}. Nothing starts until you send it.`;
    return { href: buildHash('dispatch', params), label, hint };
  }
  if (!slots)
    return { label, hint: failed ? 'Slots could not be read.' : 'Looking for a free slot…' };
  const free = freeProjectSlot(slots, project);
  if (!free) return { label, hint: 'No slot of this project is free now.' };
  const next = branch ? ` Check out ${branch} there.` : '';
  return { href: slotHref(free), label, hint: `Slot ${free} is free.${next}` };
}

function renderWorkspace(data: WorkGitTabData) {
  const { session, links, slots, slotsFailed, work, detail } = data;
  const { project } = session;
  const target = workSlotTarget(session, links?.workLinks, workBranch(session, work, detail));
  const action = target && slotAction(target, slots, slotsFailed);
  return card(
    'Workspace',
    html`<div class="fact">
        <span class="mono">${session.cwd}</span
        ><span data-testid="work-project" class="muted"
          >${project ? `Project ${project.label}` : 'No matching project'}</span
        >
      </div>
      <div class="row">
        <a class="open" data-testid="work-open-changes" href=${workspaceHref(session)}
          >Changes & diff</a
        >
        <a
          class="open"
          data-testid="work-open-files"
          href=${workspaceHref(session, { tab: 'files' })}
          >Files</a
        >
        ${action?.href
          ? html`<a class="open" data-testid="work-open-slot" href=${action.href}
              >${action.label}</a
            >`
          : nothing}
      </div>
      ${action?.hint
        ? html`<div class="muted" data-testid="work-slot-hint">${action.hint}</div>`
        : nothing}`,
    'work-workspace',
  );
}

/** The unit's reading names files for display only; the workspace's own paths open their diff. */
function renderDirtyFiles({ session, detail, changes, testFilter }: WorkGitTabData) {
  const git = detail?.git;
  const all = changes?.files ?? git?.dirtyFiles ?? [];
  if (!git?.dirtyCount || !all.length) return nothing;
  const files = all.filter(({ path }) => !testFilter.hides(path));
  const summary = summarizeDiffKinds(
    (changes?.files ?? []).map(({ path, additions = 0, deletions = 0 }) => ({
      path,
      additions,
      deletions,
    })),
    testFilter.matcher,
  );
  const shown = files.slice(0, NATIVE_SESSION_WORK_DIRTY_FILES);
  const hidden = (changes ? files.length : git.dirtyCount) - shown.length;
  return html`${testFilter.renderControls(summary)}
    <ul class="mono" data-testid="work-dirty">
      ${shown.map(
        ({ path, status }) =>
          html`<li class="fact">
            <span
              >${changes
                ? html`<a href=${workspaceHref(session, { file: path })}>${path}</a>`
                : path}</span
            ><span class="muted">${workDirtyWord(status)}</span>
          </li>`,
      )}
      ${hidden > 0 ? html`<li class="muted">and ${hidden} more</li>` : nothing}
    </ul>`;
}

function renderGit(data: WorkGitTabData) {
  const { detail, changes } = data;
  const git = detail?.git;
  if (!git) return card('Branch', html`<div class="muted">Not read yet.</div>`);
  const { signature, ahead, diff, dirty } = workGitView(git, changes);
  return card(
    'Branch',
    html`<div class="row">
        <span class="mono">${git.branch ?? 'detached HEAD'} @ ${git.headSha.slice(0, 7)}</span>
        <span class="pill" data-testid="work-signature" data-tone=${signature.tone}
          >${signature.label}</span
        >
      </div>
      <div>${ahead}</div>
      ${diff
        ? html`<div class="row" data-testid="work-diffstat">
              <span data-tone="ok">+${diff.added}</span
              ><span data-tone="fail">−${diff.deleted}</span
              ><span class="muted">${diff.files}</span>
            </div>
            ${diff.added + diff.deleted
              ? html`<div class="bar diff" data-tone="ok" aria-hidden="true">
                  <div style=${`width:${diff.addedPercent}%`}></div>
                </div>`
              : nothing}`
        : nothing}
      <div>${dirty}</div>
      ${renderDirtyFiles(data)}`,
    'work-git',
  );
}

function renderEvidence(
  { proof, drops }: WorkPrEvidence<LinkedWorkItem>,
  select: (tab: WorkPanelTab) => void,
) {
  if (!proof && !drops.length) return nothing;
  const more = drops.length - PR_DROPS_SHOWN;
  return html`<div class="row evidence" data-testid="work-pr-evidence">
    ${proof
      ? html`<button
          type="button"
          data-testid="work-pr-proof"
          data-tone=${proof.tone}
          @click=${() => select('proofs')}
        >
          ${proof.label}
        </button>`
      : nothing}
    ${drops.length
      ? html`<span class="muted" data-testid="work-pr-drop-count"
          >${sessionDropCountLabel(drops.length)}</span
        >`
      : nothing}
    ${drops.slice(-PR_DROPS_SHOWN).map(itemLink)}
    ${more > 0
      ? html`<button type="button" @click=${() => select('proofs')}>${more} more</button>`
      : nothing}
  </div>`;
}

function renderPrs(data: WorkGitTabData, select: (tab: WorkPanelTab) => void) {
  const { session, links, items, drops, work, detail } = data;
  const workLinks = links?.workLinks ?? session.workLinks;
  const branch = workBranch(session, work, detail);
  const evidence = workPrEvidence(workLinks, items, drops, work, branch);
  const ci = new Map(links?.prs.map((pr) => [nativeSessionPrKey(pr), pr.ci]));
  const prs = items.filter(({ kind }) => kind === 'pr');
  if (!prs.length) return html`<div class="muted">No linked pull request.</div>`;
  return html`<ul>
    ${prs.map((item) => {
      const state = ci.get(item.id);
      const own = evidence.get(item.id);
      return html`<li data-testid="work-pr">
        <div class="fact">
          <span>${itemLink(item)}</span>
          ${state
            ? html`<span
                class="pill"
                data-testid="work-pr-ci"
                data-ci=${state}
                data-tone=${WORK_PR_CI[state].tone}
                >${WORK_PR_CI[state].label}</span
              >`
            : html`<span class="muted">CI not monitored</span>`}
        </div>
        ${own ? renderEvidence(own, select) : nothing}
      </li>`;
    })}
  </ul>`;
}

export function renderGitTab(
  data: WorkGitTabData,
  select: (tab: WorkPanelTab) => void,
): TemplateResult {
  const { links, items } = data;
  const other = items.filter(({ kind }) => kind === 'drop' || kind === 'ticket');
  return html`${renderWorkspace(data)} ${renderGit(data)}
  ${card('Pull requests', renderPrs(data, select), 'work-prs')}
  ${card(
    'Drops and tickets',
    other.length
      ? html`<ul>
          ${other.map(
            (item) =>
              html`<li class="fact">
                <span>${itemLink(item)}</span><span class="muted">${item.age ?? ''}</span>
              </li>`,
          )}
        </ul>`
      : html`<div class="muted">None linked.</div>`,
    'work-links',
  )}
  ${links?.children.length
    ? card(
        'Child sessions',
        html`<ul>
          ${links.children.map((child) => {
            const ref = parseWorkbenchRowKey(child.key);
            const href =
              ref?.entity === 'native'
                ? `#native?sessionId=${encodeURIComponent(ref.sessionId)}&executionNodeId=${encodeURIComponent(ref.executionNodeId)}`
                : undefined;
            return html`<li class="fact">
              <span>${href ? html`<a href=${href}>${child.title}</a>` : child.title}</span
              ><span class="muted">${child.state}</span>
            </li>`;
          })}
        </ul>`,
        'work-children',
      )
    : nothing}`;
}
