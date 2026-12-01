import { Image, StyleSheet, Text, View } from 'react-native';

import { formatNativeAttachmentBytes, type NativeChatAttachmentRef } from '@farmslot/protocol';

import { companionAttachmentKindBadge } from '../../../lib/native-attachments';
import { colors, fonts, radii, spacing } from '../../../lib/theme';

export function NativeMessageAttachments({
  attachments,
  previewUris,
}: {
  attachments?: readonly NativeChatAttachmentRef[];
  previewUris?: Readonly<Record<string, string>>;
}) {
  if (!attachments?.length) return null;
  return (
    <View testID="companion-native-message-attachments" style={styles.row}>
      {attachments.map((att) => {
        const uri = att.kind === 'image' ? previewUris?.[att.attachmentId] : undefined;
        return (
          <View
            key={att.attachmentId}
            testID={`companion-native-message-attachment-${att.attachmentId}`}
            style={styles.pill}
          >
            {uri ? (
              <Image source={{ uri }} style={styles.thumb} />
            ) : (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{companionAttachmentKindBadge(att)}</Text>
              </View>
            )}
            <View style={styles.meta}>
              <Text numberOfLines={1} style={styles.name}>
                {att.filename}
              </Text>
              <Text style={styles.size}>{formatNativeAttachmentBytes(att.byteLength)}</Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgBase,
    maxWidth: 210,
  },
  thumb: {
    width: 28,
    height: 28,
    borderRadius: 4,
  },
  badge: {
    minWidth: 28,
    height: 24,
    paddingHorizontal: 4,
    borderRadius: 4,
    backgroundColor: colors.bgCardHover,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    color: colors.accent,
    fontSize: 9,
    fontWeight: '700',
  },
  meta: {
    flexShrink: 1,
    minWidth: 0,
  },
  name: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  size: {
    color: colors.textMuted,
    fontSize: 10,
  },
});
