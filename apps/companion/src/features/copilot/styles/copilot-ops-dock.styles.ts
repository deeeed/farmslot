import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const copilotOpsDockStyles = StyleSheet.create({
  askBtn: {
    borderColor: colors.accent + '66',
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs,
  },
  askBtnText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  attentionDot: {
    backgroundColor: colors.statusWarn,
    borderRadius: 999,
    height: 7,
    width: 7,
  },
  badge: {
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
  },
  badgeOk: {
    backgroundColor: colors.statusOk + '18',
    borderColor: colors.statusOk + '55',
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  badgeTextOk: {
    color: colors.statusOk,
  },
  badgeTextWarn: {
    color: colors.statusWarn,
  },
  badgeWarn: {
    backgroundColor: colors.statusWarn + '1a',
    borderColor: colors.statusWarn + '66',
  },
  container: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCard,
    borderBottomWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  containerCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    marginTop: spacing.md,
    maxWidth: 460,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    width: '100%',
  },
  drawer: {
    marginTop: spacing.sm,
    maxHeight: 220,
  },
  drawerContent: {
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  overflowText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    paddingHorizontal: spacing.xs,
  },
  pillBar: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  pillLeft: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.sm,
  },
  pillText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  pillTextAttention: {
    color: colors.statusWarn,
  },
  row: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.sm,
  },
  rowMain: {
    flex: 1,
    gap: 2,
  },
  rowMeta: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 10,
  },
  rowTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  rowTop: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs + 2,
  },
  section: {
    gap: spacing.xs + 2,
  },
  sectionTitle: {
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
});
