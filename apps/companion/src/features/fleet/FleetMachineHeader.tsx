import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { formatDiskBytes, machineDiskStatus, type MachineHealth } from '@farmslot/protocol';

import { isCompanionMachineUnhealthy } from '../../lib/copilot-handoff';
import { colors, fonts, spacing, tabularNums } from '../../lib/theme';

function machineBadge(machine: MachineHealth): { label: string; color: string } {
  if (!machine.online) return { label: 'OFFLINE', color: colors.statusFail };
  if (machine.headroom === 'red') return { label: 'RED', color: colors.statusFail };
  if (machine.headroom === 'yellow') return { label: 'WARN', color: colors.statusWarn };
  return { label: 'WARN', color: colors.statusWarn };
}

export function FleetMachineHeader({
  title,
  count,
  machineHealth,
  onAskCopilot,
}: {
  title: string;
  count: number;
  machineHealth?: MachineHealth;
  onAskCopilot: (machine: MachineHealth) => void;
}) {
  const unhealthy = isCompanionMachineUnhealthy(machineHealth);
  const badge = unhealthy && machineHealth ? machineBadge(machineHealth) : null;
  const disk = machineDiskStatus(machineHealth);
  const diskAlert =
    disk && disk.level !== 'ok'
      ? {
          label: `DISK ${formatDiskBytes(disk.freeBytes)}`,
          color: disk.level === 'critical' ? colors.statusFail : colors.statusWarn,
        }
      : null;

  return (
    <View style={styles.sectionHeader}>
      <View style={styles.titleRow}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {badge ? (
          <View style={[styles.healthBadge, { backgroundColor: badge.color + '24' }]}>
            <Text style={[styles.healthBadgeText, { color: badge.color }]}>{badge.label}</Text>
          </View>
        ) : null}
        {diskAlert ? (
          <View
            testID="fleet-machine-disk-alert"
            style={[styles.healthBadge, { backgroundColor: diskAlert.color + '24' }]}
          >
            <Text style={[styles.healthBadgeText, { color: diskAlert.color }]}>
              {diskAlert.label}
            </Text>
          </View>
        ) : null}
      </View>
      <View style={styles.rightRow}>
        {unhealthy && machineHealth ? (
          <Pressable
            testID="fleet-machine-ask-copilot"
            accessibilityRole="button"
            style={styles.copilotChip}
            onPress={() => onAskCopilot(machineHealth)}
            hitSlop={6}
          >
            <Text style={styles.copilotChipText}>Ask Co-Pilot</Text>
          </Pressable>
        ) : null}
        <Text style={styles.sectionCount}>{count}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sectionHeader: {
    backgroundColor: colors.bgBase,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.sm,
    gap: spacing.sm,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 1,
  },
  rightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  sectionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  sectionCount: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  healthBadge: {
    borderRadius: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  healthBadgeText: {
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  copilotChip: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '70',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  copilotChipText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
