// ADR-080 Part A: Right-hand inspector renderer for the `#sessions` workbench.
// Renders only tabs whose layer is attached on the selected entity; zero eager xterm/diff2html.
import { html, nothing } from 'lit';

import {
  availableInspectorPanes,
  deviceLeaseOf,
  formatSecondaryReposBadge,
  formatSecondaryReposTooltip,
  resolveActiveInspectorPane,
  resolveWorkbenchRecordRepos,
  WORKBENCH_ARCHETYPE_LABELS,
  WORKBENCH_PANE_LABELS,
  type WorkbenchEntityDetail,
  type WorkbenchInspectorPane,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import './workbench-attention.js';
import './workbench-chat-layers.js';

import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { type LazyViewUpdateHost, renderLazyView } from '../shared/lazy-view-renderer.js';

const lazyPanes = createLazyViewRegistry({
  device: {
    label: 'Device',
    tagName: 'session-device-pane',
    load: () => import('../device-control/session-device-pane.js'),
  },
});

export interface WorkbenchInspectorProps {
  /** Rerendered when the lazy device pane has loaded. */
  host: LazyViewUpdateHost;
  record: WorkbenchRecord | null;
  detail: WorkbenchEntityDetail | null;
  activePane: WorkbenchInspectorPane | '';
  loading: boolean;
  /** The detail is current enough to act on, not a saved copy. */
  actable: boolean;
  error: string;
  onSelectPane(pane: WorkbenchInspectorPane): void;
  onSelectRow(key: WorkbenchRowKey): void;
}

function renderExecutionPane(record: WorkbenchRecord, detail: WorkbenchEntityDetail | null) {
  const executions = detail?.executions ?? (record.current ? [record.current] : []);
  return html`<div class="wb-card" data-testid="workbench-pane-execution">
    <strong>Execution</strong>
    ${executions.length === 0
      ? html`<div class="wb-row-meta">No active execution attached.</div>`
      : executions.map(
          (exec) =>
            html`<div class="wb-row-meta">
              <span class="wb-badge">${exec.transport}</span>
              <span>node: ${exec.executionNodeId}</span>
              <span>state: ${exec.state}</span>
              ${exec.sessionId ? html`<span>session: ${exec.sessionId}</span>` : nothing}
              ${exec.generation ? html`<span>gen: ${exec.generation.slice(0, 8)}</span>` : nothing}
              ${exec.tmuxSession ? html`<span>tmux: ${exec.tmuxSession}</span>` : nothing}
            </div>`,
        )}
    ${detail?.rootPath
      ? html`<div class="wb-row-meta">workspace: ${detail.rootPath}</div>`
      : nothing}
    ${record.ref.entity === 'native' || detail?.tmuxLinks
      ? html`<workbench-chat-layers
          .record=${record}
          .detail=${detail ?? undefined}
        ></workbench-chat-layers>`
      : nothing}
  </div>`;
}

function renderPipelinePane(
  record: WorkbenchRecord,
  detail: WorkbenchEntityDetail | null,
  onSelectRow: (key: WorkbenchRowKey) => void,
) {
  const runLayer = record.layers.run;
  const runDetail = detail?.runDetail;
  const originKey: WorkbenchRowKey | undefined = runDetail?.origin
    ? `native:${runDetail.origin.executionNodeId}/${runDetail.origin.sessionId}`
    : undefined;
  return html`<div class="wb-card" data-testid="workbench-pane-pipeline">
    <strong>Run Pipeline</strong>
    <div class="wb-row-meta">
      <span>runId: ${runLayer?.runId ?? ''}</span>
      <span>status: ${runLayer?.status ?? ''}</span>
      ${runLayer?.stage ? html`<span>stage: ${runLayer.stage}</span>` : nothing}
      ${runLayer?.familyId ? html`<span>family: ${runLayer.familyId}</span>` : nothing}
    </div>
    ${runDetail?.origin && originKey
      ? html`<div class="wb-row-meta" data-testid="workbench-run-origin">
          Origin chat:
          <button type="button" class="wb-link-btn" @click=${() => onSelectRow(originKey)}>
            ${runDetail.origin.executionNodeId}/${runDetail.origin.sessionId}
          </button>
          (principal: ${runDetail.origin.principalId})
        </div>`
      : nothing}
    ${(runDetail?.steps ?? []).map(
      (step) =>
        html`<div class="wb-row-meta">
          <span class="wb-badge">${step.status}</span>
          <span>${step.name}</span>
          ${step.detail ? html`<span>— ${step.detail}</span>` : nothing}
        </div>`,
    )}
  </div>`;
}

function renderChecklistPane(record: WorkbenchRecord, detail: WorkbenchEntityDetail | null) {
  const task = record.layers.task;
  const items = detail?.checklist?.items ?? [];
  const chatTask = detail?.chatTask;
  return html`<div class="wb-card" data-testid="workbench-pane-checklist">
    <strong>Checklist (${task?.completedSteps ?? 0}/${task?.totalSteps ?? 0})</strong>
    ${task?.signal ? html`<div class="wb-row-meta">signal: ${task.signal}</div>` : nothing}
    ${chatTask
      ? html`<div class="wb-row-meta" data-testid="workbench-chat-task">
          <span class="wb-badge">${chatTask.bound ? 'attached' : 'attaches on next resume'}</span>
          <span>from ${chatTask.source}</span>
        </div>`
      : nothing}
    ${items.length === 0
      ? html`<div class="wb-row-meta">No checklist items recorded yet.</div>`
      : items.map(
          (item) =>
            html`<div class="wb-row-meta">
              <span>${item.checked ? '[x]' : '[ ]'}</span>
              <span>${item.text}</span>
            </div>`,
        )}
  </div>`;
}

function renderAcLedgerPane(detail: WorkbenchEntityDetail | null) {
  const ledger = detail?.acLedger;
  return html`<div class="wb-card" data-testid="workbench-pane-ac-ledger">
    <strong>AC Ledger (${ledger?.proven ?? 0}/${ledger?.total ?? 0})</strong>
    ${!ledger || ledger.items.length === 0
      ? html`<div class="wb-row-meta">No acceptance criteria registered.</div>`
      : ledger.items.map(
          (item) =>
            html`<div class="wb-row-meta">
              <span class="wb-badge">${item.status}</span>
              <span>${item.id}: ${item.text}</span>
            </div>`,
        )}
  </div>`;
}

function renderChildrenPane(
  detail: WorkbenchEntityDetail | null,
  onSelectRow: (key: WorkbenchRowKey) => void,
) {
  const children = detail?.children ?? [];
  return html`<div class="wb-card" data-testid="workbench-pane-children">
    <strong>Children (${children.length})</strong>
    ${children.length === 0
      ? html`<div class="wb-row-meta">No nested child sessions or runs.</div>`
      : children.map(
          (child) =>
            html`<div class="wb-row-meta">
              <span class="wb-badge" data-archetype=${child.archetype}
                >${WORKBENCH_ARCHETYPE_LABELS[child.archetype]}</span
              >
              <button
                type="button"
                class="wb-link-btn"
                data-child-key=${child.key}
                @click=${() => onSelectRow(child.key)}
              >
                ${child.title}
              </button>
              <span>${child.state}</span>
              ${child.attentionReason
                ? html`<span class="wb-attention">${child.attentionReason}</span>`
                : nothing}
            </div>`,
        )}
  </div>`;
}

function renderPlanPane(record: WorkbenchRecord, detail: WorkbenchEntityDetail | null) {
  const plan = detail?.planSummary;
  const lead = record.roles.lead;
  return html`<div class="wb-card" data-testid="workbench-pane-plan">
    <strong>Lead Plan</strong>
    <div class="wb-row-meta">
      <span>workGraphId: ${plan?.workGraphId ?? lead?.workGraphId ?? 'none'}</span>
      ${plan?.afkEnvelopeId || lead?.afkEnvelopeId
        ? html`<span>AFK envelope: ${plan?.afkEnvelopeId ?? lead?.afkEnvelopeId}</span>`
        : nothing}
      <span>children: ${lead?.childCount ?? 0}</span>
      <span>descendant attention: ${lead?.descendantAttention ?? 0}</span>
    </div>
  </div>`;
}

function renderResourcesPane(record: WorkbenchRecord, detail: WorkbenchEntityDetail | null) {
  const leases = detail?.leases ?? record.leases;
  return html`<div class="wb-card" data-testid="workbench-pane-resources">
    <strong>Capability &amp; Device Leases (read-only)</strong>
    ${leases.length === 0
      ? html`<div class="wb-row-meta">No capability leases held or queued.</div>`
      : leases.map(
          (lease) =>
            html`<div class="wb-row-meta">
              <span class="wb-badge">${lease.role}</span>
              <strong>${lease.label}</strong>
              ${lease.windowState ? html`<span>state: ${lease.windowState}</span>` : nothing}
              ${lease.position !== undefined
                ? html`<span>queue #${lease.position}</span>`
                : nothing}
              <span>since: ${lease.since}</span>
            </div>`,
        )}
  </div>`;
}

function renderDiffPrsPane(record: WorkbenchRecord, detail: WorkbenchEntityDetail | null) {
  const prs = detail?.prs ?? [];
  return html`<div class="wb-card" data-testid="workbench-pane-diff-prs">
    <strong>Diff &amp; Linked PRs</strong>
    <div class="wb-row-meta">
      <span>failing checks: ${record.layers.passive.failingChecks}</span>
      <span>PRs: ${record.links.prCount}</span>
      <span>tickets: ${record.links.ticketCount}</span>
      <span>runs: ${record.links.runCount}</span>
      <span>drops: ${record.links.dropCount}</span>
    </div>
    ${prs.length === 0
      ? html`<div class="wb-row-meta">No linked pull requests.</div>`
      : prs.map(
          (pr) =>
            html`<div class="wb-row-meta">
              <span class="wb-badge">${pr.ci ?? 'unobserved'}</span>
              <a class="wb-pr-link" href=${pr.url} target="_blank" rel="noopener noreferrer"
                >${pr.repo}#${pr.number}</a
              >
              ${pr.role ? html`<span>(${pr.role})</span>` : nothing}
            </div>`,
        )}
  </div>`;
}

function renderPaneBody(
  pane: WorkbenchInspectorPane,
  record: WorkbenchRecord,
  { detail, host, onSelectRow }: WorkbenchInspectorProps,
) {
  switch (pane) {
    case 'chat':
    case 'terminal':
      return renderExecutionPane(record, detail);
    case 'pipeline':
      return renderPipelinePane(record, detail, onSelectRow);
    case 'checklist':
      return renderChecklistPane(record, detail);
    case 'ac-ledger':
      return renderAcLedgerPane(detail);
    case 'children':
      return renderChildrenPane(detail, onSelectRow);
    case 'plan':
      return renderPlanPane(record, detail);
    case 'resources':
      return renderResourcesPane(record, detail);
    case 'device':
      return renderLazyView(
        lazyPanes,
        'device',
        () => html`<session-device-pane .lease=${deviceLeaseOf(record)}></session-device-pane>`,
        host,
      );
    case 'diff-prs':
      return renderDiffPrsPane(record, detail);
  }
}

export function renderWorkbenchInspector(props: WorkbenchInspectorProps) {
  const { record, detail, loading, error, onSelectPane } = props;
  if (!record) {
    return html`<main class="wb-inspector" data-testid="workbench-inspector">
      <div class="wb-empty">
        Select a session, run, lead, Co-Pilot, or tmux terminal to inspect.
      </div>
    </main>`;
  }

  const panes = availableInspectorPanes(record);
  const resolvedPane = resolveActiveInspectorPane(record, props.activePane);
  const { primaryRepo, secondaryRepos } = resolveWorkbenchRecordRepos(record);
  const secondaryTooltip = secondaryRepos.length
    ? formatSecondaryReposTooltip(primaryRepo, secondaryRepos)
    : '';

  return html`<main
    class="wb-inspector"
    data-testid="workbench-inspector"
    data-selected-key=${record.key}
    data-foreign-redacted=${record.foreignRedacted ? 'true' : nothing}
  >
    <header class="wb-inspector-head">
      <div class="wb-inspector-title-row">
        <span class="wb-badge" data-archetype=${record.archetype}
          >${WORKBENCH_ARCHETYPE_LABELS[record.archetype]}</span
        >
        <h2 class="wb-inspector-title" data-testid="workbench-inspector-title">${record.title}</h2>
        <span class="wb-row-meta">${record.key}</span>
      </div>

      ${record.foreignRedacted
        ? html`<div class="wb-banner" data-testid="workbench-redacted-banner">
            Owned by another principal — workspace, links, and counts are redacted.
          </div>`
        : html`<div class="wb-row-meta" data-testid="workbench-linked-work-bar">
            ${primaryRepo ? html`<span>repo: ${primaryRepo}</span>` : nothing}
            ${secondaryRepos.length > 0
              ? html`<span
                  class="wb-multi-repo-pill"
                  data-testid="workbench-inspector-multi-repo-pill"
                  aria-label=${secondaryTooltip}
                  data-tooltip=${secondaryTooltip}
                  data-tooltip-pos="bottom-start"
                  >${formatSecondaryReposBadge(secondaryRepos.length)}</span
                >`
              : nothing}
            ${record.workspace?.project && record.workspace.project !== primaryRepo
              ? html`<span>project: ${record.workspace.project}</span>`
              : nothing}
            ${record.workspace?.branch
              ? html`<span>branch: ${record.workspace.branch}</span>`
              : nothing}
            ${record.workspace?.slotId
              ? html`<span>slot: ${record.workspace.slotId}</span>`
              : nothing}
            <span>PRs: ${record.links.prCount}</span>
            <span>tickets: ${record.links.ticketCount}</span>
            <span>runs: ${record.links.runCount}</span>
            <span>drops: ${record.links.dropCount}</span>
          </div>`}
      ${record.attention.direct
        ? html`<workbench-attention
            data-testid="workbench-attention-banner"
            .record=${record}
            .detail=${detail?.attention}
            .actable=${props.actable}
          ></workbench-attention>`
        : nothing}
    </header>

    ${error ? html`<div class="wb-error" role="alert">${error}</div>` : nothing}
    ${panes.length > 0
      ? html`<nav class="wb-tabs" role="tablist" aria-label="Inspector layers">
          ${panes.map(
            (pane) =>
              html`<button
                type="button"
                role="tab"
                class="wb-tab ${resolvedPane === pane ? 'active' : ''}"
                aria-selected=${resolvedPane === pane ? 'true' : 'false'}
                data-testid=${`workbench-tab-${pane}`}
                @click=${() => onSelectPane(pane)}
              >
                ${WORKBENCH_PANE_LABELS[pane]}
              </button>`,
          )}
        </nav>`
      : nothing}

    <div class="wb-inspector-body">
      ${loading && !detail ? html`<div class="wb-row-meta">Loading entity detail…</div>` : nothing}
      ${resolvedPane
        ? renderPaneBody(resolvedPane, record, props)
        : html`<div class="wb-empty">No inspectable layers for this redacted entity.</div>`}
    </div>
  </main>`;
}
