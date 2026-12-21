import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';

export const runsScreenStyles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.md },
  syncEmptyText: {
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  emptyWorkspaceScroll: {
    flex: 1,
  },
  emptyWorkspaceContent: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  emptyWorkspaceHero: {
    alignItems: 'flex-start',
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCard,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  emptyWorkspaceTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '900',
  },
  emptyWorkspaceCopy: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 19,
  },
  emptyActionButton: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    marginTop: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  emptyActionText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  listViewport: { flex: 1, overflow: 'hidden' },
  // No top padding: the overlay scope bar lines up with the large title's measured bottom.
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  scopeBarWrap: {
    gap: spacing.sm,
    paddingBottom: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  watchlistHeaderRail: {
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  watchlistEmptyRail: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },
  scopeBar: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  scopeMeta: {
    ...tabularNums,
    color: colors.textMuted,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    minWidth: 0,
    textTransform: 'uppercase',
  },
  scopeActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  scopeSegment: {
    minWidth: 132,
  },
  scopeToggle: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  finishedOnly: {
    alignSelf: 'flex-start',
  },
  scopeToggleActive: {
    backgroundColor: colors.statusOk + '22',
    borderColor: colors.statusOk + '88',
  },
  scopeToggleText: {
    ...tabularNums,
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  scopeToggleTextActive: {
    color: colors.statusOk,
  },
  archiveErrorBanner: {
    alignItems: 'center',
    backgroundColor: colors.statusFail + '18',
    borderBottomColor: colors.statusFail + '44',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  archiveErrorText: {
    color: colors.statusFail,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  archiveErrorDismiss: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
