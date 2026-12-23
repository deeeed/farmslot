import { useRouter } from 'expo-router';
import { useMemo } from 'react';
import { Pressable, Text } from 'react-native';

import type { SlotStatus } from '@farmslot/protocol';
import { pendingDispatches } from '@farmslot/protocol/client-cache';

import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { colors, spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldRead } from '../workers/use-held-read';

import { filterCompanionPlanInputs } from './plan-model';
import { dispatchQueuePlanningQuery } from './planning-resources';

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
      style={{ padding: spacing.sm, backgroundColor: colors.accent + '14' }}
    >
      <Text style={{ color: colors.accent }}>
        {slot ? 'Up Next' : `Dispatch queue (${pending.length})`} ›
      </Text>
      {pending.slice(0, slot ? 1 : 3).map((item) => (
        <Text key={item.id} numberOfLines={1} style={{ color: colors.textPrimary }}>
          {item.label || item.ticketOrPr} · {item.waitingReason || item.status}
        </Text>
      ))}
    </Pressable>
  );
}
