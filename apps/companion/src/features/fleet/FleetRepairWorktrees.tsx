import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { FleetPRRepairWorktreeEntry, FleetPRRepairWorktreeHost } from '@farmslot/protocol';

import { colors, fonts, spacing, tabularNums } from '../../lib/theme';

import {
  repairWorktreeEntryDetail,
  repairWorktreeHostSummary,
} from './fleet-repair-worktrees-model';

function pruneLabel(entry: FleetPRRepairWorktreeEntry, busy: boolean): string {
  if (busy) return 'Pruning...';
  return entry.canPrune ? 'Prune' : entry.ttlState === 'pruning' ? 'Pruning' : 'In use';
}

/** Host-level ephemeral repair worktrees under a Fleet machine header; hidden at 0. */
export function FleetRepairWorktrees({
  host,
  pruning,
  error,
  onPrune,
}: {
  host?: FleetPRRepairWorktreeHost;
  pruning: ReadonlySet<string>;
  error: string;
  onPrune: (entry: FleetPRRepairWorktreeEntry) => void;
}) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  if (!host?.count) return null;
  return (
    <View style={styles.strip} testID="fleet-repair-worktrees">
      <Pressable
        testID="fleet-repair-worktrees-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.summaryRow}
        onPress={() => setExpanded((value) => !value)}
      >
        <Text style={styles.title}>Ephemeral Repair Worktrees</Text>
        <Text style={styles.summary}>{repairWorktreeHostSummary(host)}</Text>
      </Pressable>
      {expanded
        ? host.entries.map((entry) => {
            const busy = pruning.has(entry.workspaceId);
            const disabled = !entry.canPrune || busy;
            return (
              <View key={entry.workspaceId} style={styles.entry} testID="fleet-repair-worktree">
                <Pressable
                  accessibilityRole="link"
                  style={styles.entryMain}
                  onPress={() =>
                    router.push({
                      pathname: '/pr-automation',
                      params: { monitorId: entry.monitorId },
                    })
                  }
                >
                  <Text style={styles.prRef} numberOfLines={1}>
                    {entry.prRef}
                  </Text>
                  <Text style={styles.detail}>{repairWorktreeEntryDetail(entry)}</Text>
                </Pressable>
                <Pressable
                  testID="fleet-repair-worktree-prune"
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  style={[styles.prune, disabled ? styles.pruneDisabled : null]}
                  onPress={() => onPrune(entry)}
                >
                  <Text style={[styles.pruneText, disabled ? styles.pruneTextDisabled : null]}>
                    {pruneLabel(entry, busy)}
                  </Text>
                </Pressable>
              </View>
            );
          })
        : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: {
    marginHorizontal: spacing.sm,
    marginBottom: spacing.sm,
    borderWidth: 1,
    borderColor: colors.bgCard,
    borderRadius: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  summaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  summary: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  entry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  entryMain: {
    flex: 1,
    gap: 2,
  },
  prRef: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  detail: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  prune: {
    borderWidth: 1,
    borderColor: colors.statusFail,
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  pruneDisabled: {
    borderColor: colors.textMuted,
  },
  pruneText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  pruneTextDisabled: {
    color: colors.textMuted,
  },
  error: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
  },
});
