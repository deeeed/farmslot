import React, { useMemo, useState } from 'react';
import { Text, View } from 'react-native';

import {
  DEFAULT_SESSION_TRANSPORT,
  type MachineHealth,
  Methods,
  type SessionTransportSettings,
  type SlotStatus,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';
import {
  type Lane,
  type LaneChoices,
  planLanes,
  ReviewDispatchViewModel,
  type TicketRef,
} from '@farmslot/review-dispatch';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { useConfigurationProjects } from '../../../hooks/useConfigurationProjects';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { getResourceCache } from '../../../lib/resource-cache';
import { useFleetStore } from '../../../store/fleet';
import { useHeldConnection } from '../../../store/held-connection';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { useCurrentFarm } from '../command-draft';
import { dispatchLanes, type TicketOutcome, useDispatchBatch } from '../dispatch-batch';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { type Choice, ChoicePills, HomeButton } from './HomeButton';

const TRANSPORT_QUERY = resourceQuery<SessionTransportSettings>(
  Methods.CONFIG_SESSION_TRANSPORT_GET,
);
/** The account may not read it, or the gateway has none: the built-in default holds. */
const NO_TRANSPORT_SETTING = new Set(['AUTH_FORBIDDEN', 'METHOD_NOT_FOUND', 'UNKNOWN_METHOD']);
const NO_SLOTS: readonly SlotStatus[] = [];
const NO_MACHINES: readonly MachineHealth[] = [];

const LIMITS: readonly Choice<LaneChoices['limit']>[] = [
  { value: 'parallel', label: 'Any free slot' },
  { value: 'two', label: 'Two slots' },
  { value: 'sequential', label: 'One at a time' },
];
const JIRA_FLOWS: readonly Choice<LaneChoices['jiraFlow']>[] = [
  { value: 'fix-bug', label: 'Fix bug' },
  { value: 'dev', label: 'Dev' },
];
const PR_FLOWS: readonly Choice<LaneChoices['prFlow']>[] = [
  { value: 'review-pr', label: 'Review PR' },
  { value: 'pr-complete', label: 'Complete PR' },
];

const named = (unset: string, names: Iterable<string>): Choice<string>[] => [
  { value: '', label: unset },
  ...[...new Set(names)].sort().map((name) => ({ value: name, label: name })),
];

/** How the runs start, or nothing while the operator's setting is not known for sure. */
function transportOf({ status, data, error }: ResourceQueryState<SessionTransportSettings>) {
  if (status === 'ready' && data) return data.defaultTransport;
  return error && NO_TRANSPORT_SETTING.has(error.code) ? DEFAULT_SESSION_TRANSPORT : undefined;
}

/** The lanes the choices make, planned again with every slot change while the sheet is open. */
function useLanes(visible: boolean, waiting: readonly TicketRef[]) {
  const [choices, setChoices] = useState<LaneChoices>({
    project: '',
    machine: '',
    limit: 'parallel',
    jiraFlow: 'fix-bug',
    prFlow: 'review-pr',
  });
  const [picker] = useState(
    () => new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } }),
  );
  const [, repaint] = useState(0);
  const projects = useConfigurationProjects().data?.projects;
  const slots = useFleetStore((state) => (visible ? state.fleet?.slots : undefined)) ?? NO_SLOTS;
  const machines =
    useFleetStore((state) => (visible ? state.fleet?.machines : undefined)) ?? NO_MACHINES;
  const { runner, model, effort } = picker.toSelection();
  const lanes = useMemo(
    () =>
      planLanes(
        waiting,
        { ...choices, runner, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
        projects ?? [],
        slots,
      ),
    [choices, effort, model, projects, runner, slots, waiting],
  );
  return {
    choices,
    choose: (change: Partial<LaneChoices>) => setChoices((held) => ({ ...held, ...change })),
    picker,
    pickerChanged: () => repaint((count) => count + 1),
    modelLabel: [runner, model ?? 'default model', effort].filter(Boolean).join(' · '),
    projects,
    slots,
    machines,
    lanes,
  };
}

function TicketRow({
  ticket,
  lane,
  outcome,
  busy,
  onRemove,
  onOpenRun,
}: {
  ticket: TicketRef;
  lane?: Lane;
  outcome?: TicketOutcome;
  busy: boolean;
  onRemove: (id: string) => void;
  onOpenRun: (runId: string) => void;
}) {
  const problem = outcome?.error ?? lane?.problem;
  const runId = outcome?.runId;
  return (
    <View testID={`dispatch-ticket-${ticket.id}`} style={styles.card}>
      <View style={styles.row}>
        <View style={styles.grow}>
          <Text style={styles.title}>{ticket.id}</Text>
          {lane?.project ? <Text style={styles.muted}>{lane.project}</Text> : null}
        </View>
        {runId ? (
          <HomeButton
            testID={`dispatch-run-${ticket.id}`}
            label="Open run"
            onPress={() => onOpenRun(runId)}
          />
        ) : (
          <HomeButton
            testID={`dispatch-remove-${ticket.id}`}
            label="Remove"
            accessibilityLabel={`Remove ${ticket.id}`}
            tone="quiet"
            disabled={busy}
            onPress={() => onRemove(ticket.id)}
          />
        )}
      </View>
      {problem ? <Text style={outcome ? styles.error : styles.warn}>{problem}</Text> : null}
    </View>
  );
}

function LaneFields({
  plan,
  tickets,
  busy,
}: {
  plan: ReturnType<typeof useLanes>;
  tickets: readonly TicketRef[];
  busy: boolean;
}) {
  const { choices, choose, projects, slots } = plan;
  const jira = tickets.filter((ref) => ref.kind === 'jira').length;
  const prs = tickets.length - jira;
  // A review reads a checkout of its own, so no slot limit holds it back.
  const slotted = jira + (choices.prFlow === 'pr-complete' ? prs : 0);
  const slotMachines = slots
    .filter((slot) => !choices.project || slot.project === choices.project)
    .map(({ machine }) => machine);
  const machines = [
    ...slotMachines,
    ...(slotted < tickets.length ? plan.machines.map(({ machine }) => machine) : []),
  ];
  return (
    <View style={styles.section}>
      <ChoicePills
        testID="dispatch-repo"
        label="Repo"
        options={named(
          'From each ticket',
          (projects ?? []).map(({ name }) => name),
        )}
        value={choices.project}
        disabled={busy}
        onChange={(project) => choose({ project, machine: '' })}
      />
      <ChoicePills
        testID="dispatch-node"
        label="Node"
        options={named('Any', machines)}
        value={choices.machine}
        disabled={busy}
        onChange={(machine) => choose({ machine })}
      />
      {jira ? (
        <ChoicePills
          testID="dispatch-ticket-flow"
          label="Ticket flow"
          options={JIRA_FLOWS}
          value={choices.jiraFlow}
          disabled={busy}
          onChange={(jiraFlow) => choose({ jiraFlow })}
        />
      ) : null}
      {prs ? (
        <ChoicePills
          testID="dispatch-pr-flow"
          label="PR flow"
          options={PR_FLOWS}
          value={choices.prFlow}
          disabled={busy}
          onChange={(prFlow) =>
            choose({
              prFlow,
              // A node picked for the review alone is no longer on offer.
              ...(prFlow === 'review-pr' || slotMachines.includes(choices.machine)
                ? {}
                : { machine: '' }),
            })
          }
        />
      ) : null}
      {slotted > 1 ? (
        <ChoicePills
          testID="dispatch-limit"
          label="Slots per repo"
          options={LIMITS}
          value={choices.limit}
          disabled={busy}
          onChange={(limit) => choose({ limit })}
        />
      ) : null}
      <ReviewDispatchPicker
        model={plan.picker}
        review={false}
        disabled={busy}
        testID="dispatch-model"
        triggerLabel={`Model: ${plan.modelLabel}`}
        onChange={plan.pickerChanged}
      />
    </View>
  );
}

/** One run per ticket or pull request pasted in the command bar. */
export function DispatchSheet({
  visible,
  tickets,
  onClose,
  onRemove,
  onAsMessage,
  onOpenRun,
}: {
  visible: boolean;
  tickets: readonly TicketRef[];
  onClose: () => void;
  onRemove: (id: string) => void;
  onAsMessage: () => void;
  onOpenRun: (runId: string) => void;
}) {
  const { busy, outcomes } = useDispatchBatch(useCurrentFarm());
  const connected = useHeldConnection();
  const waiting = useMemo(
    () => tickets.filter((ref) => !outcomes[ref.id]?.runId),
    [outcomes, tickets],
  );
  const plan = useLanes(visible, waiting);
  const setting = useResourceQuery(visible ? TRANSPORT_QUERY : undefined);
  const transport = transportOf(setting);
  const { lanes } = plan;
  const ready =
    connected &&
    !busy &&
    transport !== undefined &&
    lanes.length > 0 &&
    lanes.every((lane) => lane.params);
  const byTicket = new Map(lanes.map((lane) => [lane.ref.id, lane]));
  const total = tickets.length;
  return (
    <BottomSheet
      visible={visible}
      presentation="modal"
      keyboardAvoiding
      testID="dispatch-sheet"
      accessibilityLabel="Multi-Ticket Dispatch"
      onClose={onClose}
      header={
        <BottomSheetHeader
          title="Multi-Ticket Dispatch"
          subtitle={`${total} ticket${total === 1 ? '' : 's'}, one run each`}
          onClose={onClose}
          closeTestID="dispatch-close"
        />
      }
    >
      <BottomSheetScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.sheetBody}
      >
        <View style={styles.stack}>
          {tickets.map((ref) => (
            <TicketRow
              key={ref.id}
              ticket={ref}
              lane={byTicket.get(ref.id)}
              outcome={outcomes[ref.id]}
              busy={busy}
              onRemove={onRemove}
              onOpenRun={onOpenRun}
            />
          ))}
        </View>
        {waiting.length ? (
          <>
            <LaneFields plan={plan} tickets={waiting} busy={busy} />
            {setting.error && !transport ? (
              <View style={styles.row}>
                <Text accessibilityRole="alert" style={[styles.error, styles.grow]}>
                  How your runs start could not be read: {setting.error.message}
                </Text>
                <HomeButton
                  testID="dispatch-transport-retry"
                  label="Retry"
                  onPress={() => void getResourceCache()?.retry(TRANSPORT_QUERY)}
                />
              </View>
            ) : null}
            <HomeButton
              testID="dispatch-submit"
              label={
                busy
                  ? 'Dispatching…'
                  : `Dispatch ${waiting.length} lane${waiting.length === 1 ? '' : 's'}`
              }
              tone="primary"
              disabled={!ready}
              onPress={() => {
                if (transport) void dispatchLanes(lanes, transport);
              }}
            />
            <HomeButton
              testID="dispatch-as-message"
              label="Send as a message instead"
              tone="quiet"
              disabled={busy}
              onPress={onAsMessage}
            />
          </>
        ) : (
          <>
            <Text accessibilityRole="alert" style={styles.notice}>
              Every ticket has its run.
            </Text>
            <HomeButton testID="dispatch-done" label="Done" tone="primary" onPress={onClose} />
          </>
        )}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
