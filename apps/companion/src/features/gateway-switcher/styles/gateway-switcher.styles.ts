import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const gatewaySwitcherStyles = StyleSheet.create({
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.sm,
    maxWidth: 140,
    minHeight: 30,
    paddingHorizontal: spacing.md,
  },
  dot: { borderRadius: radii.pill, height: 8, width: 8 },
  pillText: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  body: { gap: spacing.md, padding: spacing.xl, paddingBottom: spacing.xxxl },
  row: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    minHeight: 52,
    justifyContent: 'center',
    padding: spacing.lg,
  },
  rowCurrent: { backgroundColor: colors.accent + '1F', borderColor: colors.accent },
  rowDisabled: { opacity: 0.45 },
  name: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '600' },
  detail: { color: colors.textMuted, fontSize: fonts.sizeSm },
  failed: { color: colors.statusFail, fontSize: fonts.sizeSm },
  manage: { alignItems: 'center', justifyContent: 'center', minHeight: 44 },
  manageText: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '700' },
});
