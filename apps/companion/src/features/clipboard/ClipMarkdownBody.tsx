import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';
import { colors, fonts, radii, spacing } from '../../lib/theme';
import { FileMarkdownPreview } from '../../t3/features/files/FileMarkdownPreview';
import { nativeMarkdownTextStyle } from '../native-files/native-markdown-style';

import { useDropMarkdown } from './use-drop-markdown';

type MarkdownView = 'rendered' | 'raw';

export interface ClipMarkdownBodyProps {
  contentUrl: string;
  /** The shown revision's manifest digest; other bytes are refused. */
  sha256: string;
  authHeaders?: GatewayHttpAuthHeaders;
  onLinkPress: (href: string) => void;
}

/** A markdown drop drawn as native markdown, with a Rendered/Raw toggle. */
export function ClipMarkdownBody({
  contentUrl,
  sha256,
  authHeaders,
  onLinkPress,
}: ClipMarkdownBodyProps) {
  const { state, retry } = useDropMarkdown(contentUrl, sha256, authHeaders);
  const [view, setView] = useState<MarkdownView>('rendered');

  if (state.status === 'loading') {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>Loading markdown…</Text>
      </View>
    );
  }
  if (state.status === 'error') {
    return (
      <View testID="clip-markdown-error" style={styles.center}>
        <Text style={styles.error}>{state.message}</Text>
        <Pressable
          testID="clip-markdown-retry"
          accessibilityRole="button"
          style={styles.toggle}
          onPress={retry}
        >
          <Text style={styles.toggleText}>Retry</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View testID="clip-markdown" style={styles.container}>
      <View style={styles.bar} accessibilityRole="tablist">
        {(['rendered', 'raw'] as const).map((mode) => (
          <Pressable
            key={mode}
            testID={`clip-markdown-${mode}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: view === mode }}
            style={[styles.toggle, view === mode && styles.toggleActive]}
            onPress={() => setView(mode)}
          >
            <Text style={[styles.toggleText, view === mode && styles.toggleTextActive]}>
              {mode === 'rendered' ? 'Rendered' : 'Raw'}
            </Text>
          </Pressable>
        ))}
      </View>
      {view === 'rendered' ? (
        <FileMarkdownPreview
          markdown={state.text}
          textStyle={nativeMarkdownTextStyle}
          onLinkPress={onLinkPress}
        />
      ) : (
        <ScrollView testID="clip-markdown-raw-body" contentContainerStyle={styles.raw}>
          <Text selectable style={styles.rawText}>
            {state.text}
          </Text>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  muted: { color: colors.textMuted, fontSize: fonts.sizeSm },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm, textAlign: 'center' },
  bar: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.bgCard,
  },
  toggle: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  toggleActive: { backgroundColor: colors.accent },
  toggleText: { color: colors.textSecondary, fontSize: fonts.sizeSm, fontWeight: '600' },
  toggleTextActive: { color: colors.bgBase },
  raw: { padding: spacing.lg },
  rawText: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeSm },
});
