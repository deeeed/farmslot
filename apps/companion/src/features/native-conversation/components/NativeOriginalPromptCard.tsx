import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import {
  formatOpeningPromptPreview,
  formatOpeningPromptTimestamp,
  type NativeOriginalPrompt,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useCopyText } from '../use-copy-text';

/** Most of the window the open text may take, so what follows it stays in sight. */
const OPEN_SHARE = 0.3;

/** The prompt a session began with, wherever the reader is in it. `id` names the session. */
export function NativeOriginalPromptCard({
  id,
  prompt,
}: {
  id: string;
  prompt: NativeOriginalPrompt;
}) {
  const [open, setOpen] = useState(false);
  const { height } = useWindowDimensions();
  const { copied, copy } = useCopyText(id, prompt.text);
  const time = formatOpeningPromptTimestamp(prompt.at);
  return (
    <View testID="companion-original-prompt" style={styles.card}>
      <View style={styles.head}>
        <Pressable
          testID="companion-original-prompt-toggle"
          accessibilityRole="button"
          accessibilityLabel="Original prompt"
          accessibilityState={{ expanded: open }}
          style={styles.toggle}
          onPress={() => setOpen(!open)}
        >
          <Text style={styles.title}>
            {`${open ? '▾' : '▸'} Original prompt${time ? ` · ${time}` : ''}`}
          </Text>
        </Pressable>
        <Pressable
          testID="companion-original-prompt-copy"
          accessibilityRole="button"
          accessibilityLabel="Copy original prompt"
          style={styles.copy}
          onPress={() => void copy()}
        >
          <Text style={styles.copyText}>
            {copied === undefined ? 'Copy' : copied ? 'Copied' : 'Copy failed'}
          </Text>
        </Pressable>
      </View>
      {open ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: height * OPEN_SHARE }}>
          <Text selectable testID="companion-original-prompt-text" style={styles.text}>
            {prompt.text}
          </Text>
        </ScrollView>
      ) : (
        <Text numberOfLines={2} style={styles.text}>
          {formatOpeningPromptPreview(prompt.text)}
        </Text>
      )}
      {open && prompt.notice ? <Text style={styles.notice}>{prompt.notice}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.bgCard,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  toggle: { flex: 1, minHeight: 44, justifyContent: 'center' },
  title: { color: colors.textSecondary, fontSize: fonts.sizeSm, fontWeight: '600' },
  copy: { minHeight: 44, justifyContent: 'center', paddingLeft: spacing.lg },
  copyText: { color: colors.accentHover, fontSize: fonts.sizeSm, fontWeight: '700' },
  text: { color: colors.textPrimary, fontSize: fonts.sizeMd, lineHeight: 20 },
  notice: { color: colors.textSecondary, fontSize: fonts.sizeSm },
});
