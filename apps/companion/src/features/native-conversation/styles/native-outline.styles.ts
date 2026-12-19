import { StyleSheet } from 'react-native';

import type { NativeBookmarkKind } from '@farmslot/protocol/client-cache';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export const BOOKMARK_COLORS: Readonly<Record<NativeBookmarkKind, string>> = {
  prompt: '#6cb6ff',
  plan: '#b392f0',
  link: '#56d364',
  error: colors.statusFail,
  burst: '#e0823d',
};
const MATCH = '#ffd166';

export const outlineStyles = StyleSheet.create({
  timelineRow: { flex: 1, flexDirection: 'row' },
  timelineList: { flex: 1 },
  rail: {
    width: 22,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.bgCardHover,
  },
  unloaded: { position: 'absolute', left: 0, right: 0, backgroundColor: colors.bgCardHover },
  mark: { position: 'absolute', left: 5, right: 4, height: 3, borderRadius: 2 },
  match: { position: 'absolute', left: 1, right: 1, height: 2, backgroundColor: MATCH },
  current: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 2,
    backgroundColor: colors.textPrimary,
  },
  scrub: {
    position: 'absolute',
    right: 28,
    width: 220,
    padding: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
  },
  scrubText: { color: colors.textPrimary, fontSize: fonts.sizeXs },
  sheet: { paddingHorizontal: spacing.lg, gap: spacing.md },
  tabs: { flexDirection: 'row', gap: spacing.sm },
  tab: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
  },
  tabOn: { borderColor: colors.accent, backgroundColor: colors.bgCardHover },
  tabText: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  chip: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    borderWidth: 1,
  },
  off: { opacity: 0.45 },
  chipText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
  entry: {
    minHeight: 40,
    justifyContent: 'center',
    paddingLeft: spacing.md,
    borderLeftWidth: 3,
  },
  entryHere: { backgroundColor: colors.bgCardHover },
  word: { minHeight: 36, justifyContent: 'center', paddingHorizontal: spacing.xs },
  wordOn: { borderBottomWidth: 2, borderBottomColor: MATCH },
  text: { color: colors.textPrimary, fontSize: fonts.sizeSm, lineHeight: 20 },
  identifier: { color: BOOKMARK_COLORS.plan, fontFamily: fonts.mono },
  muted: { color: colors.textSecondary, fontSize: fonts.sizeXs, lineHeight: 17 },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  grow: { flex: 1 },
  input: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
  },
  button: {
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignSelf: 'flex-start',
  },
  historyEdge: { gap: spacing.sm, paddingVertical: spacing.sm },
  loading: {
    position: 'absolute',
    top: spacing.sm,
    alignSelf: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
  },
});

/** Word sizes, from rare to frequent. */
export const WORD_SIZES = [12, 14, 16, 19, 22] as const;
