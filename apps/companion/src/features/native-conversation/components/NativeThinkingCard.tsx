import { memo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { nativeThinkingBlock, type NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import { nativeThinkingHeaderLabel } from '../../../lib/native-streaming-ui';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeThinkingCardProps {
  entry: NativeTimelineEntry;
  streaming: boolean;
  open: boolean;
  onToggle: (entryKey: number, nextOpen: boolean) => void;
}

/**
 * Collapsible live thinking card: stays open with an active dot while reasoning streams,
 * auto-collapses to a compact pill once assistant output starts or the turn ends, and
 * respects manual user toggles.
 */
export const NativeThinkingCard = memo(function NativeThinkingCard({
  entry,
  streaming,
  open,
  onToggle,
}: NativeThinkingCardProps) {
  const block = nativeThinkingBlock(entry, !streaming);
  const label = nativeThinkingHeaderLabel(entry, streaming);
  return (
    <View
      testID={`companion-native-entry-${entry.key}`}
      style={[styles.thinkingCard, streaming && styles.thinkingCardStreaming]}
    >
      <Pressable
        testID="companion-native-thinking-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={styles.thinkingToggle}
        onPress={() => onToggle(entry.key, !open)}
      >
        <View style={styles.thinkingHeaderRow}>
          {streaming ? <View style={styles.thinkingPulse} /> : null}
          <Text style={styles.thinkingLabel} numberOfLines={1}>
            {open ? '▾' : '▸'} {label}
          </Text>
          {!open && block?.preview ? (
            <Text style={styles.thinkingPreview} numberOfLines={1}>
              {block.preview}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {open && block?.text ? (
        <ScrollView
          testID="companion-native-thinking-body"
          nestedScrollEnabled
          style={styles.thinkingBody}
        >
          <Text selectable style={styles.thinkingText}>
            {block.text}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
});
