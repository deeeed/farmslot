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
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.lg },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: '#050712aa' },
  panel: {
    width: '100%',
    maxWidth: 520,
    maxHeight: '85%',
    borderRadius: radii.lg,
    backgroundColor: colors.bgCard,
    overflow: 'hidden',
  },
  heading: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
  },
  metrics: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  metric: { width: '45%' },
  sheetBody: { gap: spacing.lg, padding: spacing.xl, paddingBottom: spacing.xxl },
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
