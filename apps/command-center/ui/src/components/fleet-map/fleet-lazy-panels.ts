import { html, nothing, type TemplateResult } from 'lit';

import type {
  MachineHealth,
  MachinePauseExecuteParams,
  MachinePauseMode,
  MachinePausePreviewResult,
  MachinePauseRestoreParams,
  MachinePauseRestoreResult,
  MachinePauseSelector,
  MachinePauseStatusResult,
  ResourcePressureCleanupCandidate,
  ResourcePressureHistoryResult,
  ResourcePressureSnapshotResult,
  SlotStatus,
} from '@farmslot/protocol';

import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import {
  type LazyViewUpdateHost,
  renderLazyOverlay,
  renderLazyView,
} from '../shared/lazy-view-renderer.js';

import type { ResourceGroup } from './fleet-canvas.js';
import type { MachinePauseBusyAction } from './machine-pause-dialog.js';
import type { MachineSetupModalParams } from './machine-setup-modal.js';
import type { DirtyManualReleasePrompt } from './slot-manual-session-modal.js';

export type FleetLazyPanelKey =
  | 'slot-actions-modal'
  | 'slot-manual-session-modal'
  | 'fleet-refresh-modal'
  | 'machine-pressure-overview'
  | 'resource-overview'
  | 'machine-pause-dialog'
  | 'resource-cleanup-preview'
  | 'pr-repair-worktrees-strip'
  | 'machine-setup-modal'
  | 'slot-card';

let loadedMachineSetup: typeof import('./machine-setup-modal.js') | undefined;

export const fleetLazyPanels = createLazyViewRegistry<FleetLazyPanelKey>({
  'slot-actions-modal': {
    label: 'Slot Actions',
    tagName: 'slot-actions-modal',
    load: () => import('../slot-actions/slot-actions-modal.js'),
  },
  'slot-manual-session-modal': {
    label: 'Manual Session',
    tagName: 'slot-manual-session-modal',
    load: () => import('./slot-manual-session-modal.js'),
  },
  'fleet-refresh-modal': {
    label: 'Bulk Release',
    tagName: 'fleet-refresh-modal',
    load: () => import('../slot-actions/fleet-refresh-modal.js'),
  },
  'machine-pressure-overview': {
    label: 'Resource Pressure',
    tagName: 'machine-pressure-overview',
    load: () => import('./machine-pressure-overview.js'),
  },
  'resource-overview': {
    label: 'Resources',
    tagName: 'resource-overview',
    load: () => import('./resource-overview.js'),
  },
  'machine-pause-dialog': {
    label: 'Machine Pause',
    tagName: 'machine-pause-dialog',
    load: () => import('./machine-pause-dialog.js'),
  },
  'resource-cleanup-preview': {
    label: 'Cleanup Preview',
    tagName: 'resource-cleanup-preview',
    load: () => import('./resource-cleanup-preview.js'),
  },
  'pr-repair-worktrees-strip': {
    label: 'Repair Worktrees',
    tagName: 'pr-repair-worktrees-strip',
    load: () => import('./pr-repair-worktrees-strip.js'),
  },
  'machine-setup-modal': {
    label: 'Node Setup',
    load: async () => {
      loadedMachineSetup = await import('./machine-setup-modal.js');
    },
  },
  'slot-card': {
    label: 'Slot Cards',
    tagName: 'slot-card',
    load: () => import('./slot-card.js'),
  },
});

export function preloadFleetResourceViews(): Promise<void> {
  return Promise.all([
    fleetLazyPanels.load('machine-pressure-overview'),
    fleetLazyPanels.load('resource-overview'),
  ]).then(() => undefined);
}

export function renderLazyMachineSetupModal(
  params: MachineSetupModalParams & { host: LazyViewUpdateHost },
): TemplateResult | typeof nothing {
  return renderLazyOverlay(
    fleetLazyPanels,
    'machine-setup-modal',
    () => loadedMachineSetup?.renderMachineSetupModal(params) ?? html``,
    { host: params.host, onClose: params.onClose },
  );
}

export function renderLazySlotManualSessionModal(params: {
  launchSlot?: SlotStatus;
  dirtyRelease?: DirtyManualReleasePrompt;
  onClose: () => void;
  host: LazyViewUpdateHost;
}): TemplateResult | typeof nothing {
  if (!params.launchSlot && !params.dirtyRelease) return nothing;
  return renderLazyOverlay(
    fleetLazyPanels,
    'slot-manual-session-modal',
    () => html`
      <slot-manual-session-modal
        .launchSlot=${params.launchSlot}
        .dirtyRelease=${params.dirtyRelease}
        @close=${params.onClose}
      ></slot-manual-session-modal>
    `,
    { host: params.host, onClose: params.onClose },
  );
}

export function renderLazySlotActionsModal(params: {
  slotId: string;
  onClose: () => void;
  host: LazyViewUpdateHost;
}): TemplateResult | typeof nothing {
  if (!params.slotId) return nothing;
  return renderLazyOverlay(
    fleetLazyPanels,
    'slot-actions-modal',
    () => html`
      <slot-actions-modal
        slot-id=${params.slotId}
        ?open=${true}
        @close=${params.onClose}
      ></slot-actions-modal>
    `,
    { host: params.host, onClose: params.onClose },
  );
}

export function renderLazyFleetRefreshModal(params: {
  open: boolean;
  slotIds: string[];
  onClose: (released: boolean) => void;
  host: LazyViewUpdateHost;
}): TemplateResult | typeof nothing {
  if (!params.open) return nothing;
  return renderLazyOverlay(
    fleetLazyPanels,
    'fleet-refresh-modal',
    () => html`
      <fleet-refresh-modal
        .slotIds=${params.slotIds}
        ?open=${true}
        @close=${(event: CustomEvent<{ released: boolean }>) =>
          params.onClose(event.detail.released)}
      ></fleet-refresh-modal>
    `,
    { host: params.host, onClose: () => params.onClose(false) },
  );
}

export function renderLazyMachinePressureOverview(params: {
  snapshot?: ResourcePressureSnapshotResult;
  historyPreview?: ResourcePressureHistoryResult;
  visibleMachines?: string[];
  machineHealthMap: Map<string, MachineHealth>;
  onOpenMachinePause: (machine: string) => void;
  host: LazyViewUpdateHost;
}): TemplateResult {
  return renderLazyView(
    fleetLazyPanels,
    'machine-pressure-overview',
    () => html`
      <machine-pressure-overview
        .snapshot=${params.snapshot}
        .historyPreview=${params.historyPreview}
        .visibleMachines=${params.visibleMachines}
        .machineHealthMap=${params.machineHealthMap}
        @machine-pressure-open=${(event: CustomEvent<{ machine: string }>) =>
          params.onOpenMachinePause(event.detail.machine)}
      ></machine-pressure-overview>
    `,
    params.host,
  );
}

export function renderLazyMachinePauseDialog(params: {
  machine: string;
  mode: MachinePauseMode;
  preview?: MachinePausePreviewResult;
  status?: MachinePauseStatusResult;
  restorePreview?: MachinePauseRestoreResult;
  busy: MachinePauseBusyAction;
  actionError: string;
  connectionStale: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onModeChange: (mode: MachinePauseMode) => void;
  onExecute: (detail: MachinePauseExecuteParams) => void;
  onSelectionChange: (detail: {
    scope: 'pause' | 'restore';
    selector: MachinePauseSelector;
  }) => void;
  onRestore: (detail: Extract<MachinePauseRestoreParams, { execute: true }>) => void;
  host: LazyViewUpdateHost;
}): TemplateResult | typeof nothing {
  if (!params.machine) return nothing;
  return renderLazyOverlay(
    fleetLazyPanels,
    'machine-pause-dialog',
    () => html`
      <machine-pause-dialog
        .open=${true}
        .machine=${params.machine}
        .mode=${params.mode}
        .preview=${params.preview}
        .status=${params.status}
        .restorePreview=${params.restorePreview}
        .busy=${params.busy}
        .actionError=${params.actionError}
        .connectionStale=${params.connectionStale}
        @machine-pause-close=${params.onClose}
        @machine-pause-refresh=${params.onRefresh}
        @machine-pause-mode-change=${(event: CustomEvent<{ mode: MachinePauseMode }>) =>
          params.onModeChange(event.detail.mode)}
        @machine-pause-execute=${(event: CustomEvent<MachinePauseExecuteParams>) =>
          params.onExecute(event.detail)}
        @machine-pause-selection-change=${(
          event: CustomEvent<{ scope: 'pause' | 'restore'; selector: MachinePauseSelector }>,
        ) => params.onSelectionChange(event.detail)}
        @machine-pause-restore=${(
          event: CustomEvent<Extract<MachinePauseRestoreParams, { execute: true }>>,
        ) => params.onRestore(event.detail)}
      ></machine-pause-dialog>
    `,
    { host: params.host, onClose: params.onClose },
  );
}

export function renderLazyResourceCleanupPreview(params: {
  snapshot?: ResourcePressureSnapshotResult;
  busy: boolean;
  onClose: () => void;
  onConfirm: (targets: ResourcePressureCleanupCandidate[]) => void;
  host: LazyViewUpdateHost;
}): TemplateResult | typeof nothing {
  if (!params.snapshot) return nothing;
  return renderLazyOverlay(
    fleetLazyPanels,
    'resource-cleanup-preview',
    () => html`
      <resource-cleanup-preview
        .snapshot=${params.snapshot}
        .busy=${params.busy}
        @cleanup-preview-close=${params.onClose}
        @cleanup-preview-confirm=${(
          event: CustomEvent<{ targets: ResourcePressureCleanupCandidate[] }>,
        ) => params.onConfirm(event.detail.targets)}
      ></resource-cleanup-preview>
    `,
    { host: params.host, onClose: params.onClose },
  );
}

export function renderLazyResourceGroups(params: {
  fetched: boolean;
  groups: ResourceGroup[];
  onlineMachines: Set<string>;
  slotsById: Map<string, SlotStatus>;
  onRefresh: () => void;
  host: LazyViewUpdateHost;
}): TemplateResult {
  if (!params.fetched) return html`<div class="empty">Resource details loading…</div>`;
  if (params.groups.length === 0) return html`<div class="empty">No resources found</div>`;
  return renderLazyView(
    fleetLazyPanels,
    'resource-overview',
    () => html`
      ${params.groups.map(
        (g) => html`
          <resource-overview
            .resourceId=${g.key}
            .label=${g.label}
            .entries=${g.entries}
            .onlineMachines=${params.onlineMachines}
            .slotsById=${params.slotsById}
            @refresh-resources=${params.onRefresh}
          ></resource-overview>
        `,
      )}
    `,
    params.host,
  );
}
