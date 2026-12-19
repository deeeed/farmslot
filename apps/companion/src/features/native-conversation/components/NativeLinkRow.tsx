import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionWorkLinksRemoval, SessionWorkLinkItem } from '@farmslot/protocol';

import { colors, fonts, spacing } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

/** One linked-work row: tap opens it, the action removes it or dismisses an auto link. */
export function NativeLinkRow({
  row,
  busy,
  onOpen,
  onRemove,
}: {
  row: SessionWorkLinkItem;
  busy: boolean;
  onOpen: (row: SessionWorkLinkItem) => void;
  onRemove: (remove: NativeSessionWorkLinksRemoval) => void;
}) {
  const meta = [row.badge, row.age].filter(Boolean).join(' · ');
  return (
    <View testID={`companion-native-link-${row.kind}:${row.id}`} style={rowStyles.row}>
      <Pressable
        testID={`companion-native-link-open-${row.kind}:${row.id}`}
        accessibilityRole="link"
        disabled={!row.url && row.kind !== 'run' && row.kind !== 'drop'}
        style={rowStyles.rowLabel}
        onPress={() => onOpen(row)}
      >
        <Text style={rowStyles.label} numberOfLines={1}>
          {row.label}
          {row.auto ? '  auto' : ''}
        </Text>
        {meta ? (
          <Text style={rowStyles.meta} numberOfLines={1}>
            {meta}
          </Text>
        ) : null}
      </Pressable>
      <Pressable
        testID={`companion-native-link-remove-${row.kind}:${row.id}`}
        accessibilityRole="button"
        accessibilityHint={row.auto ? 'Auto-attachment will not add it again' : undefined}
        disabled={busy}
        style={styles.compactAction}
        onPress={() => onRemove(row.remove)}
      >
        <Text style={styles.compactActionText}>{row.auto ? 'Dismiss' : 'Remove'}</Text>
      </Pressable>
    </View>
  );
}

const rowStyles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  rowLabel: { flex: 1 },
  label: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  meta: { color: colors.textMuted, fontFamily: fonts.mono, fontSize: 10 },
});
