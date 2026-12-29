import { StyleSheet } from 'react-native';

import { fonts, radii, spacing } from '../../../lib/theme';

export const gateActionStyles = StyleSheet.create({
  panel: { padding: spacing.md, borderTopWidth: 1, gap: spacing.md },
  status: { fontSize: fonts.sizeMd, fontWeight: '600' },
  blocker: { borderLeftWidth: 3, paddingLeft: spacing.md, fontSize: fonts.sizeSm },
  label: { fontSize: fonts.sizeSm, fontWeight: '600' },
  button: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.md,
    alignItems: 'center',
  },
  disabled: { opacity: 0.65 },
  section: { gap: spacing.md },
  input: {
    minHeight: 72,
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.md,
    textAlignVertical: 'top',
  },
});
