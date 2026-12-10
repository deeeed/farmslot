import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';

export const analyticsStyles = StyleSheet.create({
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.bgCardHover,
    paddingTop: spacing.sm,
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
  },
  costValue: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  cachePill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
  },
  cachePillGood: {
    borderColor: colors.statusOk + '88',
  },
  cachePillFair: {
    borderColor: colors.statusWarn + '88',
  },
  cachePillLow: {
    borderColor: colors.statusFail + '88',
  },
  cachePillText: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  cacheTextGood: {
    color: colors.statusOk,
  },
  cacheTextFair: {
    color: colors.statusWarn,
  },
  cacheTextLow: {
    color: colors.statusFail,
  },
  tokenGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  tokenChip: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radii.sm,
    backgroundColor: colors.bgCard,
  },
  tokenLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  tokenValue: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  sectionLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  subagentList: {
    gap: 4,
  },
  subagentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  subagentLabelGroup: {
    flex: 1,
    gap: 1,
  },
  subagentLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
  },
  subagentModel: {
    color: colors.textMuted,
    fontSize: 10,
  },
  subagentDetail: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  activeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.statusOk + '88',
    backgroundColor: colors.statusOk + '1f',
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.statusOk,
  },
  activeBadgeText: {
    ...tabularNums,
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  activeStrip: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.statusOk + '55',
    backgroundColor: colors.statusOk + '12',
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    gap: 3,
  },
  activeStripRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  activeStripLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minWidth: 0,
  },
  activeStripLabel: {
    flexShrink: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  activeStripModel: {
    flexShrink: 0,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  activeStripRight: {
    ...tabularNums,
    flexShrink: 0,
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
  },
  activeStripOverflow: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  sessionCostPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgCard,
    minHeight: 24,
  },
  sessionCostPillText: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  sessionCostPillTextEstimated: {
    color: colors.textSecondary,
  },
});
