import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';

export const evalsFilterStyles = StyleSheet.create({
  // No side padding: the chips scroll edge to edge.
  bar: { gap: spacing.sm, paddingVertical: spacing.sm },
  nav: { flexDirection: 'row', gap: spacing.sm, paddingHorizontal: spacing.lg },
  navControl: { flex: 1, minWidth: 0 },
  search: { marginHorizontal: spacing.lg },
  groups: { gap: spacing.xl, paddingHorizontal: spacing.lg },
  group: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  groupLabel: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '700' },
  chip: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    justifyContent: 'center',
    maxWidth: 220,
    minHeight: 30,
    paddingHorizontal: spacing.md,
  },
  chipSelected: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  chipTextSelected: { color: colors.bgBase },
  badge: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    height: 30,
  },
  badgeActive: { backgroundColor: colors.accent + '1C', borderColor: colors.accent + '66' },
  badgeTarget: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    height: '100%',
    paddingHorizontal: spacing.sm,
  },
  badgeText: { ...tabularNums, color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  count: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  noMatch: { alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xl },
  countText: { ...tabularNums, color: colors.textSecondary, fontSize: fonts.sizeSm },
  clear: { color: colors.accent, fontSize: fonts.sizeSm, fontWeight: '700' },
});
