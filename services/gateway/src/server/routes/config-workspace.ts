// config-workspace.ts — Config, filesystem, workspace metro, diagnostics, search, git, and tmux routes

import {
  type ConfigPoolParams,
  type ConfigPoolUpdateParams,
  type ConfigProjectAutoRecoveryUpdateParams,
  type ConfigProjectBacklogUpdateParams,
  type ConfigProjectParams,
  type ConfigSlotUpdateParams,
  type ConfigTemplateOptionsParams,
  type ConfigTemplatePreviewParams,
  type ConfigTemplatesParams,
  type DiagnosticsRunParams,
  Events,
  type FileTransferCancelParams,
  type FileTransferListParams,
  type FileTransferRemoteE2eParams,
  type FileTransferSmokeParams,
  type FsDeleteParams,
  type FsListParams,
  type FsMkdirParams,
  type FsReadParams,
  type FsRenameParams,
  type FsRevealParams,
  type FsWriteParams,
  type GitBranchDiffParams,
  type GitDiffParams,
  type GitDiscardParams,
  type GitLogParams,
  type GitShowBatchParams,
  type GitShowParams,
  type GitStageParams,
  type GitStatusParams,
  type GitUnstageParams,
  Methods,
  type ProjectIntegrationMaturityParams,
  type SearchQueryParams,
  type TmuxKillPaneParams,
  type TmuxListParams,
  type TmuxNewWindowParams,
  type TmuxPasteTextParams,
  type TmuxRenameWindowParams,
  type TmuxSelectPaneParams,
  type TmuxSelectWindowParams,
  type TmuxSendKeysParams,
  type TmuxSplitParams,
  type TmuxSynchronizePanesParams,
  type TmuxWorkerCreateSessionParams,
  type TmuxWorkerEndSessionParams,
  type TmuxWorkerListParams,
  type TmuxWorkerRestoreParams,
  type TmuxZoomPaneParams,
  type WorkspaceMetroSubscribeParams,
  type WorkspaceMetroUnsubscribeParams,
} from '@farmslot/protocol';

import { restoreTmuxWorker } from '../../agents/runtime-recovery.js';
import {
  configGitHubAccounts,
  configPool,
  configPoolRaw,
  configPools,
  configPoolUpdate,
  configProject,
  configProjectAutoRecoveryUpdate,
  configProjectBacklogUpdate,
  configProjects,
  configSlotUpdate,
  configTemplateOptions,
  configTemplatePreview,
  configTemplates,
} from '../../methods/config.js';
import { diagnosticsRun } from '../../methods/diagnostics.js';
import {
  fileTransferCancel,
  fileTransferList,
  fileTransferRemoteE2e,
  fileTransferSmoke,
} from '../../methods/file-transfer.js';
import {
  fsDelete,
  fsList,
  fsMkdir,
  fsRead,
  fsRename,
  fsReveal,
  fsWrite,
} from '../../methods/filesystem.js';
import { fleetRefresh } from '../../methods/fleet.js';
import {
  gitBranchDiff,
  gitDiff,
  gitDiscard,
  gitLog,
  gitShow,
  gitShowBatch,
  gitStage,
  gitStatus,
  gitUnstage,
} from '../../methods/git.js';
import { personalPins, personalQuickAsks } from '../../methods/operator-lists.js';
import { getOperatorPrefs, setOperatorPrefs } from '../../methods/operator-prefs.js';
import type { RecordOwner } from '../../methods/owner-record-store.js';
import { projectIntegrationStatus } from '../../methods/project-integration.js';
import {
  projectCheckUpdates,
  projectExport,
  projectImport,
  projectOperation,
  projectSourceStatus,
  projectUpdate,
} from '../../methods/project-packs.js';
import { searchQuery } from '../../methods/search.js';
import {
  readSessionTransportSettings,
  writeSessionTransportSettings,
} from '../../methods/session-transport-settings.js';
import {
  tmuxKillPane,
  tmuxList,
  tmuxNewWindow,
  tmuxPasteText,
  tmuxRenameWindow,
  tmuxSelectPane,
  tmuxSelectWindow,
  tmuxSendKeys,
  tmuxSplit,
  tmuxSynchronizePanes,
  tmuxZoomPane,
} from '../../methods/tmux-control.js';
import { tmuxWorkerCreateSession } from '../../methods/tmux-worker-create.js';
import { tmuxWorkerEndSession, tmuxWorkerList } from '../../methods/tmux-workers.js';
import { metroSubscribe, metroUnsubscribe } from '../../methods/workspace.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';
import { readWorkspaceIndexRoute } from '../../resources/workspace-index-read.js';
import {
  readExternalFileSettings,
  writeExternalFileSettings,
} from '../../security/external-file-settings.js';

import { type DomainRouteContext, type DomainRouteTable, routePrincipal } from './types.js';

/** Sends a personal record to the connections of the identity it names, and to no one else. */
function toOwner(ctx: DomainRouteContext, event: string): (payload: RecordOwner) => void {
  return (payload) =>
    ctx.broadcast(
      { type: 'event', event, payload, seq: ctx.nextEventSeq() },
      payload.principalId,
      payload.principalGeneration,
    );
}

export const configWorkspaceRoutes: DomainRouteTable = {
  // Config
  [Methods.CONFIG_POOLS]: () => configPools(),
  [Methods.CONFIG_EXTERNAL_FILES_GET]: () => readExternalFileSettings(),
  [Methods.CONFIG_EXTERNAL_FILES_SET]: (p) => writeExternalFileSettings(p),
  [Methods.CONFIG_SESSION_TRANSPORT_GET]: () => readSessionTransportSettings(),
  [Methods.CONFIG_SESSION_TRANSPORT_SET]: (p) => writeSessionTransportSettings(p),
  [Methods.OPERATOR_PREFS_GET]: (_p, ctx) => getOperatorPrefs(routePrincipal(ctx), ctx.rawParams),
  [Methods.OPERATOR_PREFS_SET]: (_p, ctx) =>
    setOperatorPrefs(
      routePrincipal(ctx),
      ctx.rawParams,
      toOwner(ctx, Events.OPERATOR_PREFS_UPDATED),
    ),
  [Methods.OPERATOR_PINS_GET]: (_p, ctx) => personalPins.get(routePrincipal(ctx), ctx.rawParams),
  [Methods.OPERATOR_PINS_SET]: (_p, ctx) =>
    personalPins.set(
      routePrincipal(ctx),
      ctx.rawParams,
      toOwner(ctx, Events.OPERATOR_PINS_UPDATED),
    ),
  [Methods.OPERATOR_QUICK_ASKS_GET]: (_p, ctx) =>
    personalQuickAsks.get(routePrincipal(ctx), ctx.rawParams),
  [Methods.OPERATOR_QUICK_ASKS_SET]: (_p, ctx) =>
    personalQuickAsks.set(
      routePrincipal(ctx),
      ctx.rawParams,
      toOwner(ctx, Events.OPERATOR_QUICK_ASKS_UPDATED),
    ),
  [Methods.CONFIG_POOL]: (p) => configPool(p as ConfigPoolParams),
  [Methods.CONFIG_POOL_RAW]: (p) => configPoolRaw(p as ConfigPoolParams),
  [Methods.CONFIG_PROJECTS]: () => configProjects(),
  [Methods.CONFIG_GITHUB_ACCOUNTS]: (_p, { rawParams, state }) =>
    configGitHubAccounts(rawParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.CONFIG_GITHUB_ACCOUNTS),
    }),
  [Methods.CONFIG_PROJECT]: (p) => configProject(p as ConfigProjectParams),
  [Methods.CONFIG_TEMPLATES]: (p) => configTemplates(p as ConfigTemplatesParams),
  [Methods.CONFIG_TEMPLATE_PREVIEW]: (p) => configTemplatePreview(p as ConfigTemplatePreviewParams),
  [Methods.CONFIG_TEMPLATE_OPTIONS]: (p) => configTemplateOptions(p as ConfigTemplateOptionsParams),
  [Methods.CONFIG_SLOT_UPDATE]: async (p) => {
    const result = await configSlotUpdate(p as ConfigSlotUpdateParams);
    // Trigger fleet refresh so all clients see updated state
    await fleetRefresh();
    return result;
  },
  [Methods.CONFIG_POOL_UPDATE]: async (p) => {
    const result = await configPoolUpdate(p as ConfigPoolUpdateParams);
    await fleetRefresh();
    return result;
  },
  [Methods.CONFIG_PROJECT_AUTO_RECOVERY_UPDATE]: (p) =>
    configProjectAutoRecoveryUpdate(p as ConfigProjectAutoRecoveryUpdateParams),
  [Methods.CONFIG_PROJECT_BACKLOG_UPDATE]: (p) =>
    configProjectBacklogUpdate(p as ConfigProjectBacklogUpdateParams),
  [Methods.PROJECT_INTEGRATION_STATUS]: (p) =>
    projectIntegrationStatus(p as ProjectIntegrationMaturityParams),
  [Methods.PROJECT_IMPORT]: (p) => projectImport(p),
  [Methods.PROJECT_UPDATE]: (p) => projectUpdate(p),
  [Methods.PROJECT_EXPORT]: (p) => projectExport(p),
  [Methods.PROJECT_OPERATION]: (p) => projectOperation(p),
  [Methods.PROJECT_SOURCE_STATUS]: () => projectSourceStatus(),
  [Methods.PROJECT_CHECK_UPDATES]: (p) => projectCheckUpdates(p),

  // Filesystem
  [Methods.FS_INDEX]: (p, ctx) => readWorkspaceIndexRoute(ctx.method, p, routePrincipal(ctx)),
  [Methods.FS_LIST]: (p) => fsList(p as FsListParams),
  [Methods.FS_READ]: (p) => fsRead(p as FsReadParams),
  [Methods.FS_WRITE]: (p) => fsWrite(p as FsWriteParams),
  [Methods.FS_RENAME]: (p) => fsRename(p as FsRenameParams),
  [Methods.FS_DELETE]: (p) => fsDelete(p as FsDeleteParams),
  [Methods.FS_REVEAL]: (p) => fsReveal(p as FsRevealParams),
  [Methods.FS_MKDIR]: (p) => fsMkdir(p as FsMkdirParams),

  // Workspace — Metro logs
  [Methods.WORKSPACE_METRO_SUBSCRIBE]: (p, { emit, state }) =>
    metroSubscribe(p as WorkspaceMetroSubscribeParams, emit, state.id),
  [Methods.WORKSPACE_METRO_UNSUBSCRIBE]: (p, { state }) =>
    metroUnsubscribe(p as WorkspaceMetroUnsubscribeParams, state.id),

  // Diagnostics & file transfer
  [Methods.DIAGNOSTICS_RUN]: (p) => diagnosticsRun(p as DiagnosticsRunParams),
  [Methods.FILE_TRANSFER_SMOKE]: (p) => fileTransferSmoke(p as FileTransferSmokeParams),
  [Methods.DIAGNOSTICS_FILE_TRANSFER_SMOKE]: (p) => fileTransferSmoke(p as FileTransferSmokeParams),
  [Methods.DIAGNOSTICS_FILE_TRANSFER_REMOTE_E2E]: (p) =>
    fileTransferRemoteE2e(p as FileTransferRemoteE2eParams),
  [Methods.FILE_TRANSFER_CANCEL]: (p) => fileTransferCancel(p as FileTransferCancelParams),
  [Methods.FILE_TRANSFER_LIST]: (p) => fileTransferList(p as FileTransferListParams),

  // Search
  [Methods.SEARCH_QUERY]: (p) => searchQuery(p as SearchQueryParams),

  // Git
  [Methods.GIT_STATUS]: (p) => gitStatus(p as GitStatusParams),
  [Methods.GIT_DIFF]: (p) => gitDiff(p as GitDiffParams),
  [Methods.GIT_LOG]: (p) => gitLog(p as GitLogParams),
  [Methods.GIT_SHOW]: (p) =>
    (p as { paths?: unknown }).paths !== undefined
      ? gitShowBatch(p as GitShowBatchParams)
      : gitShow(p as GitShowParams),
  [Methods.GIT_STAGE]: (p) => gitStage(p as GitStageParams),
  [Methods.GIT_UNSTAGE]: (p) => gitUnstage(p as GitUnstageParams),
  [Methods.GIT_DISCARD]: (p) => gitDiscard(p as GitDiscardParams),
  [Methods.GIT_BRANCH_DIFF]: (p) => gitBranchDiff(p as GitBranchDiffParams),

  // Tmux control & workers
  [Methods.TMUX_SPLIT]: (p) => tmuxSplit(p as TmuxSplitParams),
  [Methods.TMUX_SELECT_PANE]: (p) => tmuxSelectPane(p as TmuxSelectPaneParams),
  [Methods.TMUX_KILL_PANE]: (p) => tmuxKillPane(p as TmuxKillPaneParams),
  [Methods.TMUX_ZOOM_PANE]: (p) => tmuxZoomPane(p as TmuxZoomPaneParams),
  [Methods.TMUX_NEW_WINDOW]: (p) => tmuxNewWindow(p as TmuxNewWindowParams),
  [Methods.TMUX_SELECT_WINDOW]: (p) => tmuxSelectWindow(p as TmuxSelectWindowParams),
  [Methods.TMUX_RENAME_WINDOW]: (p) => tmuxRenameWindow(p as TmuxRenameWindowParams),
  [Methods.TMUX_LIST]: (p) => tmuxList(p as TmuxListParams),
  [Methods.TMUX_WORKER_LIST]: (p) => tmuxWorkerList((p ?? {}) as TmuxWorkerListParams),
  [Methods.TMUX_WORKER_CREATE_SESSION]: (p) =>
    tmuxWorkerCreateSession(p as TmuxWorkerCreateSessionParams),
  [Methods.TMUX_WORKER_END_SESSION]: (p) => tmuxWorkerEndSession(p as TmuxWorkerEndSessionParams),
  [Methods.TMUX_WORKER_RESTORE]: (p) => restoreTmuxWorker(p as TmuxWorkerRestoreParams),
  [Methods.TMUX_SEND_KEYS]: (p) => tmuxSendKeys(p as TmuxSendKeysParams),
  [Methods.TMUX_PASTE_TEXT]: (p) => tmuxPasteText(p as TmuxPasteTextParams),
  [Methods.TMUX_SYNCHRONIZE_PANES]: (p) => tmuxSynchronizePanes(p as TmuxSynchronizePanesParams),
};
