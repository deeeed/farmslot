import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  formatRepairTierLabel,
  type PlanMonitoredPRProjection,
  type PRMonitor,
  prMonitorZeroSlotSummary,
  repairTierShortCode,
  resolveRepairTier,
  viewToggleMapField,
} from '@farmslot/protocol';

import { useViewChoice } from '../../../components/view-state';
import {
  buildCompanionZeroSlotActions,
  prExecutionText,
  prMonitorFreshness,
} from '../../../lib/pr-automation';
import { useConnectionStore } from '../../../store/connection';
import { styles } from '../styles/pr-automation-styles';
import type { PRAutomationController } from '../use-pr-automation-controller';

import { PRButton, PRDisclosure } from './PRControls';

export const PlanMonitoredPrSection = React.memo(function PlanMonitoredPrSection({
  visible,
  items,
  onOpenPrs,
  onOpenRun,
}: {
  visible: boolean;
  items: readonly PlanMonitoredPRProjection[];
  onOpenPrs: (id: string) => void;
  onOpenRun: (id: string) => void;
}) {
  if (!visible || items.length === 0) return null;
  return (
    <View testID="companion-plan-monitored-prs">
      <Text style={styles.title}>0-Slot Monitored PRs ({items.length})</Text>
      {items.map((item) => (
        <View
          key={item.monitorId}
          style={styles.card}
          testID={`companion-plan-monitored-pr-${item.monitorId}`}
        >
          <View style={styles.row}>
            <Text style={styles.title} numberOfLines={1}>
              {item.repo}#{item.prNumber}
            </Text>
            <Text style={styles.muted}>
              {item.isZeroSlot ? '0-slot' : 'Active'}
              {item.activeTierShortLabel ? ` | Tier ${item.activeTierShortLabel}` : ''}
            </Text>
          </View>
          <Text style={styles.muted} numberOfLines={2}>
            {item.title}
          </Text>
          <Text style={styles.muted}>
            {item.openIncidentCount > 0
              ? `${item.openIncidentCount} issue${item.openIncidentCount === 1 ? '' : 's'}`
              : 'Clean'}{' '}
            | {item.workspaceFootprintLabel}
          </Text>
          <View style={styles.row}>
            <Pressable
              testID={`companion-plan-monitored-pr-open-${item.monitorId}`}
              onPress={() => onOpenPrs(item.monitorId)}
            >
              <Text style={styles.text}>Open in #prs</Text>
            </Pressable>
            {item.activeRepairRunId ? (
              <Pressable
                testID={`companion-plan-monitored-pr-run-${item.monitorId}`}
                onPress={() => onOpenRun(item.activeRepairRunId!)}
              >
                <Text style={styles.text}>Repair run</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ))}
    </View>
  );
});

function PRMonitorZeroSlotSummaryLine({ monitor }: { monitor: PRMonitor }) {
  const zeroSlot = prMonitorZeroSlotSummary(monitor);
  const tierCode = repairTierShortCode(zeroSlot.activeTier);
  return (
    <Text style={styles.text} testID={`companion-pr-monitor-status-${monitor.id}`}>
      {monitor.lifecycle} | {zeroSlot.isZeroSlot ? '0-slot' : 'Active slot'} |{' '}
      {zeroSlot.workspaceFootprintLabel}
      {tierCode ? ` | Tier ${tierCode}` : ''}
    </Text>
  );
}

function PRMonitorZeroSlotControls({
  monitor,
  disabled,
  slots,
  openRepair,
}: {
  monitor: import('@farmslot/protocol').PRMonitor;
  disabled: boolean;
  slots: readonly import('@farmslot/protocol').SlotStatus[];
  openRepair: (monitor: import('@farmslot/protocol').PRMonitor) => void;
}) {
  const client = useConnectionStore((state) => state.client);
  const zeroSlot = prMonitorZeroSlotSummary(monitor);
  const activeRunId = monitor.activeRuns?.[0]?.id;
  const actions = buildCompanionZeroSlotActions({
    mutate: (method, payload) =>
      client ? client.request(method, payload) : Promise.resolve(undefined),
    slots,
    openRepair,
  });
  return (
    <>
      {activeRunId ? (
        <PRButton
          label="Move to Long-Term Monitoring"
          testID={`companion-pr-monitor-handoff-${monitor.id}`}
          disabled={disabled}
          onPress={() => actions.handoffMonitorRun(monitor, activeRunId)}
        />
      ) : null}
      {zeroSlot.canPrune ? (
        <PRButton
          label="Prune worktree"
          testID={`companion-pr-monitor-prune-${monitor.id}`}
          disabled={disabled}
          onPress={() => actions.pruneMonitorWorkspace(monitor)}
        />
      ) : null}
      {zeroSlot.canEscalate ? (
        <PRButton
          label="Escalate to Full Slot"
          testID={`companion-pr-monitor-escalate-${monitor.id}`}
          disabled={disabled}
          onPress={() => actions.escalateMonitorToFullSlot(monitor)}
        />
      ) : null}
    </>
  );
}

function PRMonitorCardActions({
  monitor,
  vm,
  actions,
}: {
  monitor: PRMonitor;
  vm: PRAutomationController['viewModel'];
  actions: PRAutomationController['actions'];
}) {
  return (
    <View style={styles.row}>
      <PRButton
        label="Configure"
        testID={`companion-pr-monitor-edit-${monitor.id}`}
        disabled={vm.disabled}
        onPress={() => actions.openMonitor(monitor)}
      />
      <PRButton
        label="Refresh"
        disabled={vm.disabled || monitor.lifecycle !== 'active'}
        onPress={() => actions.refreshMonitor(monitor)}
      />
      <PRButton
        label={monitor.lifecycle === 'active' ? 'Pause' : 'Resume'}
        testID={`companion-pr-monitor-pause-${monitor.id}`}
        disabled={vm.disabled}
        onPress={() =>
          actions.monitorLifecycle(monitor, monitor.lifecycle === 'active' ? 'paused' : 'active')
        }
      />
      <PRButton
        label="Stop monitoring"
        disabled={vm.disabled || ['stopped', 'finished'].includes(monitor.lifecycle)}
        onPress={() => actions.monitorLifecycle(monitor, 'stopped')}
      />
      <PRButton
        label="Request repair"
        disabled={vm.disabled || monitor.lifecycle !== 'active'}
        onPress={() => actions.openRepair(monitor)}
      />
      <PRMonitorZeroSlotControls
        monitor={monitor}
        disabled={vm.disabled}
        slots={vm.slots}
        openRepair={actions.openRepair}
      />
    </View>
  );
}

export function PRMonitorCards({ viewModel: vm, actions }: PRAutomationController) {
  const [expanded, setExpanded] = useViewChoice(viewToggleMapField('prMonitors'));
  const monitors = vm.watches.monitors
    .filter(
      (monitor) =>
        (!vm.teamId || monitor.config.teamId === vm.teamId) &&
        (vm.history ||
          !['stopped', 'finished'].includes(monitor.lifecycle) ||
          vm.focusedMonitorId === monitor.id),
    )
    .sort(
      (left, right) =>
        Number(right.id === vm.focusedMonitorId) - Number(left.id === vm.focusedMonitorId),
    );
  return (
    <>
      <PRButton
        label="Add PR monitoring"
        testID="companion-pr-monitor-add"
        disabled={vm.disabled}
        onPress={() => actions.openMonitor()}
      />
      {!monitors.length && (
        <Text style={styles.muted}>
          No subscriptions in this view. Add any accessible PR to monitor it independently of runs.
        </Text>
      )}
      {monitors.map((monitor) => (
        <View key={monitor.id} style={styles.card} testID={`companion-pr-monitor-${monitor.id}`}>
          <PRButton
            label={`${monitor.config.pr.repo}#${monitor.config.pr.number}`}
            onPress={() => actions.openPR(monitor)}
          />
          <Text style={styles.title} numberOfLines={expanded[monitor.id] ? undefined : 2}>
            {monitor.observation?.title ?? 'Awaiting PR details'}
          </Text>
          <PRMonitorZeroSlotSummaryLine monitor={monitor} />
          <Text style={styles.muted}>
            {monitor.config.policy.mode === 'notify-only' ? 'Notify only' : 'Automatic repair'} ·{' '}
            {prMonitorFreshness(monitor)} · {monitor.config.account.login}
          </Text>
          <PRButton
            label={expanded[monitor.id] ? 'Hide details' : 'Show details'}
            testID={`companion-pr-monitor-details-${monitor.id}`}
            expanded={Boolean(expanded[monitor.id])}
            onPress={() =>
              setExpanded((current) => ({ ...current, [monitor.id]: !current[monitor.id] }))
            }
          />
          {monitor.observationError && <Text style={styles.error}>{monitor.observationError}</Text>}
          <Text style={styles.attention}>
            {
              monitor.incidents.filter((incident) => !incident.resolvedAt && !incident.handledAt)
                .length
            }{' '}
            outstanding incidents
          </Text>
          {!expanded[monitor.id] ? null : (
            <>
              {monitor.observation && (
                <Text style={styles.text}>
                  {monitor.observation.state} · {monitor.observation.mergeability} ·{' '}
                  {monitor.observation.reviewDecision}
                </Text>
              )}
              {!!monitor.observation?.checks?.length && (
                <PRDisclosure
                  label={`checks (${monitor.observation.checks.length})`}
                  testID={`companion-pr-monitor-checks-${monitor.id}`}
                >
                  {(monitor.observation?.checks ?? []).map((check) => (
                    <Text key={check.key} style={styles.muted}>
                      {check.name}: {check.status}
                    </Text>
                  ))}
                </PRDisclosure>
              )}
              {monitor.incidents
                .filter((incident) => vm.history || !incident.resolvedAt)
                .map((incident) => (
                  <View key={incident.id} style={styles.card}>
                    <Text style={styles.text}>{incident.signal.summary}</Text>
                    <Text style={styles.muted}>
                      {incident.resolvedAt
                        ? 'Resolved'
                        : incident.handledAt
                          ? 'Handled; awaiting provider resolution'
                          : 'Needs attention'}{' '}
                      · {incident.attemptCount} repair attempts
                    </Text>
                    {incident.waitingReason && (
                      <Text style={styles.attention}>{incident.waitingReason}</Text>
                    )}
                    {incident.resumeCondition && (
                      <Text style={styles.attention}>{incident.resumeCondition}</Text>
                    )}
                    {incident.snoozedUntil && (
                      <Text style={styles.muted}>
                        Snoozed until {new Date(incident.snoozedUntil).toLocaleString()}
                      </Text>
                    )}
                    {incident.acknowledgedAt && <Text style={styles.muted}>Acknowledged</Text>}
                    {!incident.resolvedAt && (
                      <View style={styles.row}>
                        <PRButton
                          label="Acknowledge"
                          disabled={vm.disabled}
                          onPress={() => actions.acknowledgeIncident(monitor, incident.id, false)}
                        />
                        <PRButton
                          label="Snooze 1 hour"
                          disabled={vm.disabled}
                          onPress={() => actions.acknowledgeIncident(monitor, incident.id, true)}
                        />
                      </View>
                    )}
                    {incident.runId && (
                      <PRButton
                        label="Open repair run"
                        onPress={() => actions.openRun(incident.runId!)}
                      />
                    )}
                  </View>
                ))}
              {(monitor.repairs ?? [])
                .filter((repair) => vm.history || !['finished', 'cancelled'].includes(repair.state))
                .map((repair) => (
                  <View key={repair.id} style={styles.card}>
                    <Text style={styles.text}>
                      Repair {repair.state} · {repair.mode} ·{' '}
                      {formatRepairTierLabel(resolveRepairTier(repair))}
                    </Text>
                    <Text style={styles.muted}>{prExecutionText(repair.execution)}</Text>
                    {repair.waitingReason && (
                      <Text style={styles.attention}>{repair.waitingReason}</Text>
                    )}
                    {repair.nextAdmissionAt && (
                      <Text style={styles.muted}>
                        Next eligible {new Date(repair.nextAdmissionAt).toLocaleString()}
                      </Text>
                    )}
                    {repair.runId && (
                      <PRButton
                        label="Open repair run"
                        onPress={() => actions.openRun(repair.runId!)}
                      />
                    )}
                  </View>
                ))}
              <PRMonitorCardActions monitor={monitor} vm={vm} actions={actions} />
            </>
          )}
        </View>
      ))}
    </>
  );
}
