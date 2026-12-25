import { html, type TemplateResult } from 'lit';

import { Methods } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import '../shared/hydrating-placeholder.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { isExpectedReadAbsence } from '../../utils/resource-read-status.js';

import type { SlotView } from './slot-view.js';
import { clearSlotViewPinnedRunUrl, type SlotViewUrlSyncTarget } from './slot-view-url-effects.js';
import { requestedRunFromHash } from './slot-view-url-state.js';

export const RUN_NO_LONGER_OWNS_WORKSPACE_MESSAGE = 'Run no longer owns this slot workspace';

export type SlotViewWorkspaceAbsenceMethod = typeof Methods.FS_LIST | typeof Methods.GIT_STATUS;

export type SlotViewWorkspaceAbsence =
  | {
      kind: 'run-released';
      runId: string | null;
      shortRunId: string | null;
      branch: string | null;
      message: string;
    }
  | {
      kind: 'unavailable';
      message: string;
    };

export interface SlotViewWorkspaceAbsenceView {
  slotId: string;
  _isLive: boolean;
  _showIgnored: boolean;
  _linkedRun: { id: string } | null;
  _slot: { branch?: string | null } | null;
  _workspaceReads?: {
    stateOf?: (method: string, params: unknown) => ResourceQueryState<unknown> | undefined;
    retry: () => Promise<void>;
    clear: () => void;
  };
}

export type SlotViewLiveFilesTarget = SlotViewUrlSyncTarget &
  Pick<
    SlotView,
    | '_isLive'
    | '_linkedRun'
    | '_unpinnedWorkspaceRunId'
    | '_workspaceReads'
    | '_refreshLinkedRun'
    | '_beginLiveRecovery'
  >;

function safeRequestedRunFromHash(): string | null {
  return typeof location === 'undefined' ? null : requestedRunFromHash();
}

export function slotViewWorkspaceAbsence(
  view: SlotViewWorkspaceAbsenceView,
  method: SlotViewWorkspaceAbsenceMethod,
): SlotViewWorkspaceAbsence | null {
  if (!view._isLive || !view.slotId) return null;
  const params =
    method === Methods.FS_LIST
      ? { slotId: view.slotId, path: '.', includeIgnored: view._showIgnored }
      : { slotId: view.slotId };
  const state = view._workspaceReads?.stateOf?.(method, params);
  if (!state || state.data !== undefined || !isExpectedReadAbsence(state)) return null;
  const message = state.error?.message || 'Workspace observation unavailable';
  if (message === RUN_NO_LONGER_OWNS_WORKSPACE_MESSAGE) {
    const runId = view._linkedRun?.id ?? safeRequestedRunFromHash() ?? null;
    const branch = view._slot?.branch?.trim() || null;
    return {
      kind: 'run-released',
      runId,
      shortRunId: runId ? runId.slice(0, 8) : null,
      branch,
      message,
    };
  }
  return {
    kind: 'unavailable',
    message,
  };
}

export function showSlotViewLiveFiles(view: SlotViewLiveFilesTarget): void {
  const releasedRunId = view._linkedRun?.id ?? safeRequestedRunFromHash() ?? null;
  view._unpinnedWorkspaceRunId = releasedRunId;
  clearSlotViewPinnedRunUrl(view);
  view._linkedRun = null;
  view._workspaceReads.clear();
  void view._refreshLinkedRun(null);
  if (view._isLive) {
    void view._beginLiveRecovery();
  }
}

export function renderSlotViewWorkspaceAbsence(
  absence: SlotViewWorkspaceAbsence,
  handlers: {
    onShowLiveFiles: () => void;
    onRetry: () => void;
  },
): TemplateResult {
  if (absence.kind === 'run-released') {
    const heading = absence.shortRunId
      ? `Run ${absence.shortRunId} released this slot`
      : 'Run released this slot';
    const note = absence.branch
      ? `The slot checkout is now on ${absence.branch}.`
      : 'Files are hidden so retired run context stays separate from the current checkout.';
    return html`
      <div class="sv-workspace-absence" role="status" data-testid="workspace-run-released">
        <div class="sv-workspace-absence-title">${heading}</div>
        <div class="sv-workspace-absence-copy">${note}</div>
        <button
          class="sv-workspace-absence-btn"
          type="button"
          data-testid="show-live-slot-files"
          @click=${handlers.onShowLiveFiles}
        >
          Show live slot files
        </button>
      </div>
    `;
  }
  return html`
    <div class="sv-workspace-absence" role="status" data-testid="workspace-read-unavailable">
      <div class="sv-workspace-absence-copy">${absence.message}</div>
      <button
        class="sv-workspace-absence-btn"
        type="button"
        data-testid="retry-workspace-read"
        @click=${handlers.onRetry}
      >
        Retry
      </button>
    </div>
  `;
}

export function renderSlotViewSidebarWorkspaceAbsence(
  view: SlotView,
  method: SlotViewWorkspaceAbsenceMethod,
): TemplateResult | null {
  const absence = slotViewWorkspaceAbsence(view, method);
  if (!absence) return null;
  return renderSlotViewWorkspaceAbsence(absence, {
    onShowLiveFiles: () => showSlotViewLiveFiles(view),
    onRetry: () => void view._workspaceReads.retry(),
  });
}

export function renderSlotViewSidebarSourceEmpty(
  view: SlotView,
  git: { repository?: boolean } | null,
): TemplateResult {
  if (git?.repository === false) {
    return html`
      <div class="sv-workspace-absence" role="status" data-testid="workspace-non-git">
        <div class="sv-workspace-absence-copy">
          Not a git repository — file editing and browsing remain available.
        </div>
      </div>
    `;
  }
  return (
    renderSlotViewSidebarWorkspaceAbsence(view, Methods.GIT_STATUS) ??
    html`<div
      style="padding: ${spacing.lg}; color: ${colors.textMuted}; font-size: ${fonts.sizeSm}"
    >
      No git data
    </div>`
  );
}

export function renderSlotFilesSkeleton(error = '', retry?: () => void) {
  return html`<farm-hydrating message="Workspace files" .error=${error} @retry=${retry}
    ><div style="display:grid;gap:12px;min-height:340px">
      <farm-skeleton width="45%"></farm-skeleton>${Array.from(
        { length: 7 },
        (_, index) =>
          html`<div style=${`padding-left:${(index % 3) * 12}px`}>
            <farm-skeleton kind="row" width="80%"></farm-skeleton>
          </div>`,
      )}
    </div></farm-hydrating
  >`;
}

export function renderSlotViewWorkspaceAbsenceStyles(): string {
  return `
      slot-view .sv-workspace-absence {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: ${spacing.sm};
        margin: ${spacing.md};
        padding: ${spacing.md};
        border: 1px solid ${colors.borderControl};
        border-radius: ${radii.sm};
        background: ${colors.bgCard};
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeXs};
        line-height: 1.45;
      }
      slot-view .sv-workspace-absence-title {
        font-weight: 600;
        color: ${colors.textPrimary};
      }
      slot-view .sv-workspace-absence-copy {
        color: ${colors.textMuted};
      }
      slot-view .sv-workspace-absence-btn {
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeXs};
        padding: 5px 10px;
        border-radius: ${radii.sm};
        border: 1px solid ${colors.accent}44;
        background: ${colors.accent}22;
        color: ${colors.textAccent};
        cursor: pointer;
      }
      slot-view .sv-workspace-absence-btn:hover {
        background: ${colors.accent}33;
      }
`;
}
