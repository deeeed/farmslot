import { StyleSheet } from 'react-native';

import {
  colors,
  floatingCopilotGutter,
  fonts,
  radii,
  spacing,
  tabularNums,
} from '../../../lib/theme';

/** Off the tabs the Co-Pilot button rests about 156pt up; the last row can scroll clear of it. */
export const LIST_BOTTOM_CLEARANCE = floatingCopilotGutter + 96;

export const deviceListStyles = StyleSheet.create({
  viewport: { flex: 1, overflow: 'hidden' },
  listContent: { paddingHorizontal: spacing.lg },
  largeTitle: { paddingBottom: spacing.xs, paddingTop: spacing.md },

  filterBar: { gap: spacing.md, paddingBottom: spacing.md, paddingTop: spacing.xs },
  searchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  search: { flex: 1 },
  clear: {
    alignItems: 'center',
    backgroundColor: colors.accent + '1C',
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    height: 30,
    paddingHorizontal: spacing.md + 2,
  },
  clearText: { ...tabularNums, color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  chipRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
  },
  chip: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    maxWidth: 180,
    minHeight: 28,
    paddingHorizontal: spacing.md + 2,
  },
  chipSelected: { backgroundColor: colors.accent + '22', borderColor: colors.accent },
  chipAlert: { borderColor: colors.statusFail + '66' },
  chipText: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: fonts.sizeSm - 1,
    fontWeight: '700',
  },
  chipCount: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeSm - 1,
    fontWeight: '800',
  },
  chipTextSelected: { color: colors.accent },
  chipTextAlert: { color: colors.statusFail },
  chipDivider: { backgroundColor: colors.borderStrong, height: 16, width: 1 },

  host: { gap: spacing.xs, paddingBottom: spacing.md, paddingTop: spacing.md },
  hostRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm + 2, minHeight: 36 },
  /** Counts drop under the name when large text leaves no room beside it. */
  hostText: {
    alignItems: 'center',
    columnGap: spacing.md,
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  hostName: {
    color: colors.textPrimary,
    maxWidth: '100%',
    fontSize: fonts.sizeLg,
    fontWeight: '700',
  },
  hostCount: { ...tabularNums, color: colors.textMuted, fontSize: fonts.sizeSm },

  idle: {
    alignItems: 'center',
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderStyle: 'dashed',
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm + 2,
    marginBottom: spacing.sm + 2,
    minHeight: 40,
    paddingHorizontal: spacing.lg,
  },
  idleText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
});
