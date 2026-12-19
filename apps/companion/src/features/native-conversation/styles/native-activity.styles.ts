import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';

export const activityStyles = StyleSheet.create({
  sheet: { paddingHorizontal: spacing.lg, gap: spacing.md },
  section: { gap: spacing.sm },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  sectionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  row: {
    padding: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    gap: spacing.xs + 1,
  },
  rowBlocked: { borderColor: colors.statusWarn + '88' },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rowTitle: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  elapsed: { ...tabularNums, color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '700' },
  detail: { color: colors.textSecondary, fontSize: fonts.sizeXs, lineHeight: 16 },
  mono: {
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    lineHeight: 15,
  },
  tail: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    lineHeight: 14,
    padding: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.bgSurface,
  },
  kind: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  action: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  actionDanger: { borderColor: colors.statusFail + '88' },
  actionText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
  actionDangerText: { color: colors.statusFail },
  disabled: { opacity: 0.45 },
  empty: { color: colors.textMuted, fontSize: fonts.sizeSm, paddingVertical: spacing.lg },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
});
