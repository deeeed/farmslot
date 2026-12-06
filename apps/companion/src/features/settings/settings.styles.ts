import { StyleSheet } from 'react-native';

import { colors, fonts, radii, spacing } from '../../lib/theme';

export const settingsStyles = StyleSheet.create({
  captureEndMarker: {
    height: 1,
  },
  content: {
    gap: spacing.xl,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.xs,
  },
  quickConnectCard: {
    backgroundColor: colors.statusWarn + '12',
    borderColor: colors.statusWarn + '55',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    padding: spacing.lg,
  },
  quickConnectHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quickConnectTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  quickConnectBody: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  pairingImportText: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  quickConnectButtons: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quickBtn: {
    alignItems: 'center',
    borderRadius: radii.md,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    justifyContent: 'center',
    minHeight: 38,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  quickBtnPrimary: {
    backgroundColor: colors.accent,
  },
  quickBtnSecondary: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
  },
  quickBtnPrimaryText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  quickBtnSecondaryText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  inlineAuthBlock: {
    borderTopColor: colors.borderSubtle,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    paddingTop: spacing.md,
  },
  inlineInput: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm + 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  inlineAuthActions: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  inlineLink: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  inlineSaveBtn: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    marginLeft: 'auto',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  inlineSaveText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  requiredSetupCard: {
    alignItems: 'center',
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.lg,
  },
  requiredSetupCopy: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  requiredSetupEyebrow: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  requiredSetupTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  requiredSetupText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
  },
  requiredSetupButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  requiredSetupButtonText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  miniBadge: {
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
  },
  miniBadgeText: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
  },
  disabledButton: {
    opacity: 0.45,
  },
});
