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
  subagentLabel: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
  },
  subagentDetail: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
});
