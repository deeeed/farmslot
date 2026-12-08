import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const copilotStyles = StyleSheet.create({
  alwaysOnCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    marginTop: spacing.lg,
    padding: spacing.lg,
    width: '100%',
    maxWidth: 460,
  },
  alwaysOnCardEmbedded: {
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
    maxWidth: undefined,
    width: undefined,
  },
  alwaysOnHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  alwaysOnHint: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  alwaysOnLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  alwaysOnSectionLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    marginTop: spacing.lg,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '900' },
  choiceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  container: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xxl },
  embeddedBar: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCard,
    borderBottomWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  embeddedToggle: {
    alignItems: 'center',
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  embeddedToggleActive: {
    backgroundColor: colors.accent + '1a',
    borderColor: colors.accent,
  },
  embeddedToggleText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  embeddedToggleTextActive: {
    color: colors.accent,
  },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm, marginTop: spacing.md },
  fallbackMeta: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  fieldGroup: {
    gap: spacing.xs + 2,
  },
  hint: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 20,
    marginTop: spacing.sm,
    maxWidth: 420,
    textAlign: 'center',
  },
  icon: {
    alignItems: 'center',
    backgroundColor: colors.accent + '18',
    borderRadius: 999,
    height: 56,
    justifyContent: 'center',
    marginBottom: spacing.lg,
    width: 56,
  },
  pendingDraft: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    marginTop: spacing.lg,
    padding: spacing.md,
    width: '100%',
  },
  pendingDraftLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    marginBottom: spacing.xs,
    textTransform: 'uppercase',
  },
  pendingDraftText: { color: colors.textSecondary, fontSize: fonts.sizeSm, lineHeight: 19 },
  pill: {
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  pillActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  pillDisabled: {
    opacity: 0.45,
  },
  pillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  pillTextActive: {
    color: colors.accent,
  },
  scrollContent: {
    alignItems: 'center',
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
  },
  status: { color: colors.textSecondary, fontSize: fonts.sizeMd, marginTop: spacing.sm },
  statusPill: {
    borderRadius: 999,
    borderWidth: 1,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    maxWidth: '100%',
  },
  statusPillEmbedded: {
    flexShrink: 1,
    marginTop: 0,
  },
  statusPillError: {
    backgroundColor: colors.statusFail + '1a',
    borderColor: colors.statusFail + '66',
  },
  statusPillText: {
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  statusPillTextError: {
    color: colors.statusFail,
  },
  statusPillTextWarn: {
    color: colors.statusWarn,
  },
  statusPillWarn: {
    backgroundColor: colors.statusWarn + '1a',
    borderColor: colors.statusWarn + '66',
  },
  terminalBanner: {
    alignItems: 'flex-start',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  terminalBannerBody: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  terminalBannerError: {
    backgroundColor: colors.statusFail + '16',
    borderBottomColor: colors.statusFail + '55',
  },
  terminalBannerIcon: {
    marginTop: 1,
  },
  terminalBannerMuted: {
    backgroundColor: colors.bgCard,
    borderBottomColor: colors.bgCardHover,
  },
  terminalBannerReason: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 17,
  },
  terminalBannerScroll: {
    maxHeight: 84,
  },
  terminalBannerTitle: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  terminalBannerTitleError: {
    color: colors.statusFail,
  },
  terminalBannerTitleMuted: {
    color: colors.textPrimary,
  },
  terminalBannerTitleWarn: {
    color: colors.statusWarn,
  },
  terminalBannerWarn: {
    backgroundColor: colors.statusWarn + '16',
    borderBottomColor: colors.statusWarn + '55',
  },
  title: { color: colors.textPrimary, fontSize: 24, fontWeight: '900' },
});
