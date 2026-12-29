import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const planningListStyles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bgBase },
  button: {
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
  },
  buttonText: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '700' },
  retry: { alignSelf: 'flex-start', marginHorizontal: spacing.lg, marginBottom: spacing.md },
  list: { gap: spacing.md, padding: spacing.lg },
  card: {
    padding: spacing.lg,
    gap: spacing.md,
    backgroundColor: colors.bgSurface,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
  },
  cardPressed: { backgroundColor: colors.bgCardHover },
  cardTop: { alignItems: 'flex-start', flexDirection: 'row', gap: spacing.sm },
  badges: { alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  badgesGrow: { flex: 1 },
  waiting: { color: colors.statusWarn, fontSize: fonts.sizeSm },
  bannerRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  bannerRows: { gap: spacing.sm, padding: spacing.md, backgroundColor: colors.accent + '14' },
  bannerHead: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '700' },
  bannerDot: { borderRadius: 4, height: 8, width: 8 },
  bannerTitle: { color: colors.textPrimary, flex: 1, fontSize: fonts.sizeSm },
  bannerTarget: { flexDirection: 'row', flexShrink: 1, maxWidth: '45%' },
  heading: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '800' },
  meta: { color: colors.textMuted, fontSize: fonts.sizeSm },
  ref: { color: colors.textSecondary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  status: { color: colors.accent, fontSize: fonts.sizeSm },
  details: {
    gap: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.bgCardHover,
    paddingTop: spacing.md,
  },
  node: { gap: spacing.sm },
  empty: { color: colors.textMuted, padding: spacing.lg, fontSize: fonts.sizeSm },
});
