import { StyleSheet } from 'react-native';

import { colors, floatingCopilotGutter, fonts, radii, spacing } from '../../../lib/theme';

export const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '44',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    marginBottom: spacing.xl,
    padding: spacing.lg,
  },
  header: {
    alignItems: 'center',
    columnGap: spacing.md,
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingRight: floatingCopilotGutter,
  },
  title: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '900' },
  count: { color: colors.textSecondary, fontSize: fonts.sizeSm },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  tile: { flexBasis: '30%', flexGrow: 1, gap: spacing.xs, maxWidth: '48%', minWidth: 0 },
  media: {
    alignItems: 'center',
    aspectRatio: 1,
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    justifyContent: 'center',
    overflow: 'hidden',
    width: '100%',
  },
  image: { height: '100%', width: '100%' },
  play: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  playGlyph: { color: colors.textPrimary, fontSize: fonts.sizeLg, marginLeft: 3 },
  videoTag: {
    bottom: spacing.sm,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    left: spacing.md,
    position: 'absolute',
  },
  label: { color: colors.textMuted, fontSize: fonts.sizeXs },
  empty: { color: colors.textMuted, fontSize: fonts.sizeSm },
  viewAll: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 32 },
  viewAllText: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '800' },
});
