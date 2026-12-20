import { html, nothing, type TemplateResult } from 'lit';

import {
  evaluateRunLongTermHandoffEligibility,
  formatRepairTierLabel,
  isPRWorkspaceExecutionProfile,
  Methods,
  monitoredPRUrl,
  type PRMonitor,
  prMonitorZeroSlotSummary,
  type PRSlotExecutionProfile,
  repairTierShortCode,
  resolveRepairTier,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';
import type { CommandMethod } from '@farmslot/protocol/client-cache';

export function findHandoffCandidateRunForPR(
  prNumber: number,
  project: string | undefined,
  runs: readonly RunListRow[],
): RunListRow | undefined {
  return runs.find(
    (run) =>
      run.prNumber === prNumber &&
      (!project || run.project === project) &&
      evaluateRunLongTermHandoffEligibility({
        status: run.status,
        decisions: run.decisions,
        park: run.detachedCiWatch
          ? { detachedCiWatch: true, slotFreedAt: run.updatedAt }
          : undefined,
      }).eligible,
  );
}

export function renderPRRowZeroSlotBadges(
  monitors: readonly PRMonitor[],
): TemplateResult | typeof nothing {
  const active = monitors.find((item) => item.lifecycle === 'active');
  const summary = active ? prMonitorZeroSlotSummary(active) : null;
  if (!summary?.isZeroSlot) return nothing;
  const tierCode = repairTierShortCode(summary.activeTier);
  return html`<span
    class="reason-chip reason-tone-info"
    data-testid="pr-row-zero-slot-badge"
    title=${`0-slot monitoring (${summary.workspaceFootprintLabel})`}
    >0-slot${tierCode ? ` | Tier ${tierCode}` : ''}</span
  >`;
}

export function renderPRDetailHandoffAction(params: {
  prNumber: number;
  project?: string;
  runs: readonly RunListRow[];
  monitors: readonly PRMonitor[];
  onHandoff: (runId: string) => Promise<void> | void;
}): TemplateResult | typeof nothing {
  const alreadyZeroSlot = params.monitors.some(
    (m) => m.lifecycle === 'active' && prMonitorZeroSlotSummary(m).isZeroSlot,
  );
  const run = findHandoffCandidateRunForPR(params.prNumber, params.project, params.runs);
  if (!run || alreadyZeroSlot) return nothing;
  return html`<button
    class="guard-toggle"
    data-testid="pr-move-long-term-monitoring"
    @click=${() => void params.onHandoff(run.id)}
  >
    Move to Long-Term Monitoring
  </button>`;
}

export function eligibleActiveHandoffRunForMonitor(
  monitor: PRMonitor,
): NonNullable<PRMonitor['activeRuns']>[number] | undefined {
  const work = monitor.activeRuns ?? [];
  if (!work.length) return undefined;
  // Never offer handoff while any active worker, review, fix, or gate run is active.
  if (work.some((run) => !evaluateRunLongTermHandoffEligibility({ status: run.status }).eligible)) {
    return undefined;
  }
  return work[0];
}

export async function dispatchMonitorCardMutation(params: {
  action: string;
  monitor: PRMonitor;
  incidentOrRunId?: string;
  slots: readonly SlotStatus[];
  mutate: <T>(method: CommandMethod, payload: unknown) => Promise<T | undefined>;
  openEdit: () => void;
  openRepair: () => void;
}): Promise<void> {
  const { action, monitor, incidentOrRunId, mutate, openEdit, openRepair } = params;
  if (action === 'edit') return openEdit();
  if (action === 'repair') return openRepair();
  const base = { id: monitor.id, revision: monitor.revision };
  if (action === 'prune-workspace') {
    await mutate(Methods.PR_WATCH_PRUNE_WORKSPACE, {
      ...base,
      ...(monitor.repairWorkspace
        ? {
            machine: monitor.repairWorkspace.machine,
            workspaceId: monitor.repairWorkspace.workspaceId,
          }
        : {}),
    });
    return;
  }
  if (action === 'handoff') {
    const runId = incidentOrRunId ?? eligibleActiveHandoffRunForMonitor(monitor)?.id;
    if (runId) await mutate(Methods.PR_WATCH_HANDOFF, { runId });
    return;
  }
  if (action === 'escalate') {
    const execution: PRSlotExecutionProfile | undefined =
      monitor.config.policy.mode === 'automatic-repair' &&
      !isPRWorkspaceExecutionProfile(monitor.config.policy.execution)
        ? structuredClone(monitor.config.policy.execution)
        : undefined;
    if (execution && monitor.config.project) {
      await mutate(Methods.PR_WATCH_ESCALATE, {
        ...base,
        project: monitor.config.project,
        execution,
        reason: 'Escalated to full slot from #prs',
      });
      return;
    }
    return openRepair();
  }
  if (action === 'refresh') await mutate(Methods.PR_WATCH_REFRESH, { id: monitor.id });
  else if (action === 'acknowledge' || action === 'snooze')
    await mutate(Methods.PR_WATCH_ACKNOWLEDGE, {
      ...base,
      incidentId: incidentOrRunId,
      ...(action === 'snooze'
        ? { snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() }
        : {}),
    });
  else
    await mutate(Methods.PR_WATCH_LIFECYCLE, {
      ...base,
      lifecycle: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'stopped',
    });
}

function time(value?: string) {
  return value ? new Date(value).toLocaleString() : 'Not observed yet';
}
function runLink(id?: string) {
  return id
    ? html`<a href=${`#sessions?kind=run&run=${encodeURIComponent(id)}`}>Open run</a>`
    : nothing;
}

function renderMonitorZeroSlotBadges(monitor: PRMonitor) {
  const zeroSlot = prMonitorZeroSlotSummary(monitor);
  const tierCode = repairTierShortCode(zeroSlot.activeTier);
  const activeRepair = monitor.repairs?.find(
    (repair) => repair.state !== 'finished' && repair.state !== 'cancelled',
  );
  return html`${zeroSlot.isZeroSlot
      ? html`<span class="monitor-badge" data-testid="pr-monitor-zero-slot-badge">0-slot</span>`
      : nothing}${tierCode
      ? html`<span class="monitor-badge attention" data-testid="pr-monitor-tier-badge"
          >Tier ${tierCode}</span
        >`
      : nothing}<span class="monitor-badge" data-testid="pr-monitor-workspace-footprint"
      >${zeroSlot.workspaceFootprintLabel}</span
    >${activeRepair
      ? html`<span class="monitor-badge attention">Repair ${activeRepair.state}</span>`
      : nothing}`;
}
function renderMonitorZeroSlotActions(
  monitor: PRMonitor,
  disabled: boolean,
  act: (action: string, monitor: PRMonitor, incidentId?: string) => void,
) {
  const zeroSlot = prMonitorZeroSlotSummary(monitor);
  const eligibleHandoff = eligibleActiveHandoffRunForMonitor(monitor);
  return html`${eligibleHandoff
    ? html`<button
        data-testid="pr-monitor-handoff"
        ?disabled=${disabled}
        @click=${() => act('handoff', monitor, eligibleHandoff.id)}
      >
        Move to Long-Term Monitoring
      </button>`
    : nothing}${zeroSlot.canPrune
    ? html`<button
        data-testid="pr-monitor-prune-workspace"
        ?disabled=${disabled}
        @click=${() => act('prune-workspace', monitor)}
      >
        Prune worktree
      </button>`
    : nothing}${zeroSlot.canEscalate
    ? html`<button
        data-testid="pr-monitor-escalate"
        ?disabled=${disabled}
        @click=${() => act('escalate', monitor)}
      >
        Escalate to Full Slot
      </button>`
    : nothing}`;
}

export function monitorCard(
  monitor: PRMonitor,
  disabled: boolean,
  act: (action: string, monitor: PRMonitor, incidentId?: string) => void,
  expanded = false,
  contextual = false,
) {
  const observation = monitor.observation;
  const incidents = monitor.incidents.filter((incident) => !incident.resolvedAt);
  const work = monitor.activeRuns ?? [];
  const workOngoing = work.length > 0;
  const workSuspended = monitor.lifecycle === 'active' && workOngoing;
  const stale =
    monitor.lifecycle === 'active' &&
    !workSuspended &&
    (!observation ||
      Date.now() - Date.parse(observation.checkedAt) > monitor.config.pollIntervalMs + 60_000);
  const minutes = monitor.config.pollIntervalMs / 60_000;
  const interval = minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes} min`;
  return html`<details
    ?open=${expanded}
    class="card monitor-card"
    data-monitor-id=${monitor.id}
    data-work-suspended=${String(workSuspended)}
    aria-busy=${String(disabled)}
  >
    <summary data-testid="pr-monitor-summary">
      <span class="monitor-heading">
        <span class="monitor-heading-row">
          ${contextual
            ? nothing
            : html`<a
                class="monitor-pr"
                href=${monitoredPRUrl(monitor.config.pr)}
                target="_blank"
                rel="noopener noreferrer"
                >${monitor.config.pr.repo}#${monitor.config.pr.number}</a
              >`}
          <span class="row monitor-badges">
            <span class="monitor-badge"
              >${workSuspended
                ? 'Work ongoing'
                : {
                    active: 'Monitoring',
                    paused: 'Paused',
                    stopped: 'Stopped',
                    finished: 'Finished',
                  }[monitor.lifecycle]}</span
            >
            <span
              class="monitor-badge ${workOngoing ||
              monitor.observationError ||
              stale ||
              incidents.length
                ? 'attention'
                : ''}"
            >
              ${workOngoing
                ? workSuspended
                  ? 'Checks paused'
                  : 'Work ongoing'
                : monitor.observationError
                  ? 'Check failed'
                  : stale
                    ? 'Awaiting fresh check'
                    : !observation
                      ? 'Awaiting first check'
                      : incidents.length
                        ? `${incidents.length} issue${incidents.length === 1 ? '' : 's'}`
                        : 'No issues detected'}
            </span>
            ${renderMonitorZeroSlotBadges(monitor)}
          </span>
        </span>
        ${contextual
          ? nothing
          : html`<span class="monitor-title">${observation?.title ?? 'Awaiting PR details'}</span>`}
        <span class="row monitor-meta">
          <span
            >${monitor.config.policy.mode === 'notify-only' ? 'Notify only' : 'Automatic repair'} ·
            Every ${interval}</span
          >
          ${workOngoing
            ? html`<span class="attention" data-testid="pr-monitor-active-work">
                ${work.map(
                  (run) =>
                    html`<a href=${`#sessions?kind=run&run=${encodeURIComponent(run.id)}`}
                      >${run.slotId ?? `Run ${run.id.slice(0, 8)}`}</a
                    > `,
                )}
              </span>`
            : monitor.lifecycle === 'active' && monitor.nextCheckAt
              ? html`<span
                  >Next check
                  <time datetime=${monitor.nextCheckAt} title=${time(monitor.nextCheckAt)}
                    >${new Date(monitor.nextCheckAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}</time
                  ></span
                >`
              : nothing}
          <span class="monitor-expand-label">Details and actions</span>
        </span>
      </span>
    </summary>
    <div class="monitor-content">
      ${workOngoing
        ? html`<p class="attention">
              ${workSuspended
                ? 'Automated checks and new repairs are paused while this PR has active work. Monitoring resumes on its schedule when that work ends.'
                : `Active work is present. Monitoring remains ${monitor.lifecycle} until you resume it.`}
              Previous alerts remain below.
            </p>
            ${work.map(
              (run) =>
                html`<p>
                  ${run.status} · ${runLink(run.id)}
                  ${run.slotId
                    ? html`·
                        <a href=${`#slot/${encodeURIComponent(run.slotId)}`}
                          >Open slot ${run.slotId}</a
                        >`
                    : nothing}
                </p>`,
            )}`
        : nothing}
      <p class="muted">
        ${observation?.author ?? monitor.config.account.login} ·
        ${monitor.config.project ?? 'No project'} · Last checked ${time(observation?.checkedAt)}
      </p>
      ${stale
        ? html`<p class="attention">Observation is stale. Current PR health is unknown.</p>`
        : nothing}
      ${monitor.observationError ? html`<p class="error">${monitor.observationError}</p>` : nothing}
      ${observation
        ? html`<p>
            ${observation.state} · ${observation.mergeability} ·
            ${observation.reviewDecision.replaceAll('-', ' ')}
          </p>`
        : nothing}
      ${incidents.length
        ? html`<ul class="monitor-incidents">
            ${incidents.map(
              (incident) =>
                html`<li>
                  <a
                    class="monitor-incident-link"
                    href=${incident.signal.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    >${incident.signal.summary}</a
                  >
                  <span class="muted">
                    ${incident.attemptCount
                      ? `${incident.attemptCount} repair attempt(s)`
                      : ''}${incident.handledAt ? ' · feedback handled' : ''}${incident.snoozedUntil
                      ? ` · snoozed until ${time(incident.snoozedUntil)}`
                      : ''}</span
                  >
                  ${incident.waitingReason
                    ? html`<p class="attention">${incident.waitingReason}</p>`
                    : nothing}
                  <div class="row actions">
                    <button
                      ?disabled=${disabled || Boolean(incident.acknowledgedAt)}
                      title="Mark this alert as seen. The issue remains unresolved and monitoring continues."
                      @click=${() => act('acknowledge', monitor, incident.id)}
                    >
                      ${incident.acknowledgedAt ? 'Seen' : 'Mark as seen'}</button
                    ><button
                      ?disabled=${disabled}
                      @click=${() => act('snooze', monitor, incident.id)}
                    >
                      Snooze 1 hour</button
                    >${runLink(incident.runId)}
                  </div>
                </li>`,
            )}
          </ul>`
        : html`<p class="muted">
            ${observation && !monitor.observationError
              ? 'No recorded incidents.'
              : 'Waiting for a complete observation.'}
          </p>`}
      ${(monitor.repairs ?? [])
        .filter((repair) => repair.state !== 'finished' && repair.state !== 'cancelled')
        .map(
          (repair) =>
            html`<p class="attention">
              Repair ${repair.state} (${formatRepairTierLabel(resolveRepairTier(repair))}):
              ${repair.waitingReason ?? ''} ${runLink(repair.runId)}
            </p>`,
        )}
      <div class="row actions">
        <button
          data-testid="pr-monitor-refresh"
          ?disabled=${disabled || workSuspended || monitor.lifecycle !== 'active'}
          @click=${() => act('refresh', monitor)}
        >
          Check now
        </button>
        ${renderMonitorZeroSlotActions(monitor, disabled, act)}
        <button
          data-testid="pr-monitor-edit"
          ?disabled=${disabled}
          @click=${() => act('edit', monitor)}
        >
          Monitoring settings
        </button>
        <button
          ?disabled=${disabled}
          @click=${() => act(monitor.lifecycle === 'active' ? 'pause' : 'resume', monitor)}
          data-testid="pr-monitor-lifecycle"
        >
          ${monitor.lifecycle === 'active' ? 'Pause' : 'Resume'}
        </button>
        <button
          data-testid="pr-monitor-stop"
          ?disabled=${disabled ||
          monitor.lifecycle === 'stopped' ||
          prMonitorZeroSlotSummary(monitor).hasActiveRepair}
          @click=${() => act('stop', monitor)}
        >
          Stop monitoring
        </button>
        <button
          data-testid="pr-monitor-repair"
          ?disabled=${disabled ||
          workSuspended ||
          monitor.lifecycle !== 'active' ||
          !incidents.length}
          @click=${() => act('repair', monitor)}
        >
          Set up agent repair
        </button>
      </div>
      <p class="muted monitor-action-help">
        Mark as seen acknowledges an alert without resolving it. Monitoring settings control checks
        and notifications. Agent repair opens a setup form for work that may change this PR's code.
      </p>
    </div>
  </details>`;
}

export function renderFocusedMonitorCard(
  monitors: readonly PRMonitor[],
  focusedMonitorId: string | undefined,
  disabled: boolean,
  act: (action: string, monitor: PRMonitor, incident?: string) => void,
): TemplateResult | typeof nothing {
  if (!focusedMonitorId) return nothing;
  const monitor = monitors.find((m) => m.id === focusedMonitorId);
  if (!monitor) return nothing;
  return html`<div data-testid="pr-focused-monitor" data-monitor-id=${monitor.id}>
    ${monitorCard(monitor, disabled, act, true, true)}
  </div>`;
}
