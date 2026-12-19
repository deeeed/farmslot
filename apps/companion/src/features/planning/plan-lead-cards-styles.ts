import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../lib/theme';

export const planLeadCardStyles = StyleSheet.create({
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
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: spacing.xs,
  },
  titleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  pill: {
    backgroundColor: colors.accent + '26',
    borderColor: colors.accent + '55',
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  pillText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '700',
  },
  mutedPill: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  mutedPillText: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '600',
  },
  toggleBtn: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  toggleBtnText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  cardItem: {
    gap: spacing.xs,
  },
  metaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  metaText: {
    color: colors.textMuted,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: 11,
  },
  notice: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  error: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
});
