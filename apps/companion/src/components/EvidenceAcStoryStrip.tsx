import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import { ScalePressable } from './ui/ScalePressable';
import type { AcStoryStatusTone, AcStoryStripModel } from './evidence-ac-strip-model';

const STATUS_COLORS: Record<AcStoryStatusTone, string> = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  muted: colors.textMuted,
};

interface EvidenceAcStoryStripProps {
  model: AcStoryStripModel;
  activeClaimId: string | null;
  onSelectClaim: (claimId: string) => void;
}

export function EvidenceAcStoryStrip({
  model,
  activeClaimId,
  onSelectClaim,
}: EvidenceAcStoryStripProps) {
  if (model.total === 0) return null;
  const progressColor = STATUS_COLORS[model.progressTone];

  return (
    <View style={styles.container} testID="companion-evidence-ac-strip">
      <View style={styles.headerRow}>
        <Text style={styles.eyebrow}>Acceptance Proof</Text>
        <View
          style={[
            styles.progressPill,
            { borderColor: progressColor + '66', backgroundColor: progressColor + '18' },
          ]}
          testID="companion-evidence-ac-strip-progress"
        >
          <View style={[styles.dot, { backgroundColor: progressColor }]} />
          <Text style={[styles.progressText, { color: progressColor }]}>{model.progressLabel}</Text>
        </View>
      </View>
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.rail}
      >
        {model.pills.map((pill) => {
          const active = pill.claimId === activeClaimId;
          const dotColor = STATUS_COLORS[pill.statusTone];
          return (
            <ScalePressable
              key={pill.claimId}
              haptic="selection"
              scaleTo={0.96}
              onPress={() => onSelectClaim(pill.claimId)}
              testID={`companion-evidence-ac-pill-${pill.claimId}`}
              accessibilityRole="button"
              accessibilityLabel={pill.accessibilityLabel}
              accessibilityState={{ selected: active }}
              style={[
                styles.pill,
                active && {
                  backgroundColor: colors.accent + '1e',
                  borderColor: colors.accent,
                },
              ]}
            >
              <View style={[styles.dot, { backgroundColor: dotColor }]} />
              <Text style={[styles.pillLabel, active && styles.pillLabelActive]} numberOfLines={1}>
                {pill.shortLabel}
              </Text>
              {pill.mediaBadge ? (
                <View style={styles.mediaBadge}>
                  <Text style={styles.mediaBadgeText}>{pill.mediaBadge}</Text>
                </View>
              ) : null}
            </ScalePressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  eyebrow: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.7,
    textTransform: 'uppercase',
  },
  progressPill: {
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 1,
  },
  progressText: {
    ...tabularNums,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  rail: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    paddingRight: spacing.xs,
  },
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    minHeight: 34,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  dot: {
    borderRadius: 999,
    height: 7,
    width: 7,
  },
  pillLabel: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  pillLabelActive: {
    color: colors.textPrimary,
  },
  mediaBadge: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
  },
  mediaBadgeText: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: 9,
    fontWeight: '900',
  },
});
