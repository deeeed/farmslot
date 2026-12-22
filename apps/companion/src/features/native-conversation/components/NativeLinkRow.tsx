import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionWorkLinksRemoval, SessionWorkLinkItem } from '@farmslot/protocol';

import { colors, fonts, spacing } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

/** One linked-work row: tap opens it; while editing, the action removes it or dismisses an auto link. */
export function NativeLinkRow({
  row,
  editing,
  busy,
  onOpen,
  onRemove,
}: {
  row: SessionWorkLinkItem;
  editing: boolean;
  busy: boolean;
  /** Omitted when there is nothing left to open. */
  onOpen?: (row: SessionWorkLinkItem) => void;
  onRemove: (remove: NativeSessionWorkLinksRemoval) => void;
}) {
  const action = row.auto ? 'Dismiss' : 'Remove';
  const meta = [row.badge, row.age].filter(Boolean).join(' · ');
  return (
    <View testID={`companion-native-link-${row.kind}:${row.id}`} style={rowStyles.row}>
      <Pressable
        testID={`companion-native-link-open-${row.kind}:${row.id}`}
        accessibilityRole="link"
        disabled={!onOpen || (!row.url && row.kind !== 'run' && row.kind !== 'drop')}
        style={rowStyles.rowLabel}
        onPress={() => onOpen?.(row)}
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
      {editing ? (
        <Pressable
          testID={`companion-native-link-remove-${row.kind}:${row.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${action} ${row.label}`}
          accessibilityHint={row.auto ? 'Auto-attachment will not add it again' : undefined}
          disabled={busy}
          hitSlop={spacing.sm}
          style={styles.compactAction}
          onPress={() => onRemove(row.remove)}
        >
          <Text style={rowStyles.action}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const rowStyles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, minHeight: 32 },
  rowLabel: { flex: 1 },
  label: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
  meta: { color: colors.textSecondary, fontFamily: fonts.mono, fontSize: 10 },
  action: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '700' },
});
