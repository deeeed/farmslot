import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const headerIdentityStyles = StyleSheet.create({
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 1,
    paddingRight: spacing.md,
  },
  titleBlock: { flexShrink: 1, minWidth: 0, maxWidth: 220 },
  title: { color: colors.textPrimary, fontSize: fonts.sizeMd + 1, fontWeight: '700' },
  subtitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minWidth: 0 },
  providerIcon: { width: 12, height: 12 },
  subtitle: { flexShrink: 1, color: colors.textSecondary, fontSize: fonts.sizeXs + 1 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  iconButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.pill,
  },
  indicator: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.accentHover,
  },
  sheetTitle: { color: colors.textPrimary, fontSize: fonts.sizeLg, fontWeight: '700' },
  sheetBody: { gap: spacing.lg, paddingHorizontal: spacing.xl, paddingBottom: spacing.xxl },
  detailRow: { gap: spacing.xs },
  detailLabel: { color: colors.textMuted, fontSize: fonts.sizeXs, textTransform: 'uppercase' },
  detailValue: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontFamily: fonts.mono },
  sheetButton: {
    alignSelf: 'flex-start',
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    borderRadius: radii.md,
    backgroundColor: colors.bgCardHover,
  },
  sheetButtonText: { color: colors.accent, fontWeight: '700', fontSize: fonts.sizeSm },
});
