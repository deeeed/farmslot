import { useRouter } from 'expo-router';
import { useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { QueueItem, SlotStatus } from '@farmslot/protocol';
import { pendingDispatches } from '@farmslot/protocol/client-cache';
import { projectColor } from '@farmslot/theme';

import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { EngineBadge, FlowBadge, QueueSlotBadge } from '../runs/components/RunBadges';
import { useHeldRead } from '../workers/use-held-read';

import { planningListStyles as styles } from './styles/planning-lists';
import { filterCompanionPlanInputs } from './plan-model';
import { dispatchQueuePlanningQuery } from './planning-resources';

/** One line per item: project color, flow, title, why it waits, and its slot or else its engine. */
function PendingDispatchRow({ item }: { item: QueueItem }) {
  const bound = Boolean(item.slotId || item.allowedSlots?.length);
  return (
    <View style={styles.bannerRow}>
      <View
        accessibilityLabel={`Project ${item.project}`}
        style={[styles.bannerDot, { backgroundColor: projectColor(item.project) }]}
      />
      <FlowBadge flow={item.flowType} />
      <Text numberOfLines={1} style={styles.bannerTitle}>
        {item.label || item.ticketOrPr}
        <Text style={styles.meta}> · {item.waitingReason || item.status}</Text>
      </Text>
      <View style={styles.bannerTarget}>
        {bound || !(item.runner || item.model) ? (
          <QueueSlotBadge item={item} />
        ) : (
          <EngineBadge runner={item.runner} model={item.model} />
        )}
      </View>
    </View>
  );
}

export function PendingDispatchBanner({ slot }: { slot?: SlotStatus }) {
  const router = useRouter();
  const access = useWorkspaceRenderAccess();
  const focused = useSafeIsFocused();
  const { data } = useHeldRead(focused && access === 'farm', dispatchQueuePlanningQuery);
  const filters = useFilterStore((s) => s.filters);
  const slots = useFleetStore((s) => s.fleet?.slots);
  const pending = useMemo(() => {
    if (!data || access !== 'farm') return [];
    if (slot) return pendingDispatches(data.items, slot);
    const { queueItems } = filterCompanionPlanInputs({
      runs: [],
      slots: slots ?? [],
      queueItems: data.items,
      selectedProjects: filters.projects,
      selectedMachines: filters.machines,
    });
    return pendingDispatches(queueItems);
  }, [access, data, filters, slot, slots]);
  if (!pending.length) return null;
  return (
    <Pressable
      testID="companion-pending-dispatches"
      accessibilityRole="button"
      onPress={() => router.push('/dispatch-queue')}
      style={styles.bannerRows}
    >
      <Text style={styles.bannerHead}>
        {slot ? 'Up Next' : `Dispatch queue (${pending.length})`} ›
      </Text>
      {pending.slice(0, slot ? 1 : 3).map((item) => (
        <PendingDispatchRow key={item.id} item={item} />
      ))}
    </Pressable>
  );
}
