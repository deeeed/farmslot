import { memo, useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  formatOpeningPromptPreview,
  formatOpeningPromptTimestamp,
  formatOpeningPromptTruncatedNotice,
  hasNativeSessionInstructions,
  type NativeSessionEvent,
  type NativeSessionInstructions,
  type NativeSessionOpeningPrompt,
  shouldShowOpeningPromptBanner,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export interface NativeSessionOriginCardProps {
  openingPrompt?: NativeSessionOpeningPrompt;
  /** Precomputed visibility for `openingPrompt`; falls back to scanning `events` when omitted. */
  showOpeningPrompt?: boolean;
  events?: readonly NativeSessionEvent[];
  historyBefore?: number;
  instructions?: NativeSessionInstructions;
  sessionScope: string;
  onReadEarlier?: () => void;
}

function OpeningPromptSection({
  prompt,
  expanded,
  onToggle,
  onReadEarlier,
}: {
  prompt: NativeSessionOpeningPrompt;
  expanded: boolean;
  onToggle: () => void;
  onReadEarlier?: () => void;
}) {
  const preview = formatOpeningPromptPreview(prompt.text);
  const timestamp = formatOpeningPromptTimestamp(prompt.at);
  return (
    <View testID="native-opening-prompt" style={styles.card}>
      <Pressable
        testID="native-opening-prompt-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel="Toggle opening prompt"
        style={styles.toggleRow}
        onPress={onToggle}
      >
        <View style={styles.badge}>
          <Text style={styles.badgeText}>Started with</Text>
        </View>
        <Text numberOfLines={1} style={styles.preview}>
          {preview}
        </Text>
        {timestamp ? <Text style={styles.mutedText}>{timestamp}</Text> : null}
        <Text style={styles.mutedText}>{expanded ? '▾' : '▸'}</Text>
      </Pressable>
      {expanded ? (
        <View testID="native-opening-prompt-body" style={styles.body}>
          <Text selectable style={styles.fullText}>
            {prompt.text}
          </Text>
          {prompt.truncated ? (
            <View style={styles.footerRow}>
              <Text style={styles.mutedText}>{formatOpeningPromptTruncatedNotice()}</Text>
              {onReadEarlier ? (
                <Pressable
                  testID="native-opening-prompt-read-earlier"
                  accessibilityRole="button"
                  style={styles.actionPill}
                  onPress={onReadEarlier}
                >
                  <Text style={styles.actionPillText}>Show the start</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function SessionInstructionsSection({
  instructions,
  expanded,
  onToggle,
}: {
  instructions: NativeSessionInstructions;
  expanded: boolean;
  onToggle: () => void;
}) {
  const sources = instructions.sources ?? [];
  const label = sources.length > 0 ? `Instructions (${sources.length})` : 'Instructions';
  return (
    <View testID="native-session-instructions" style={styles.card}>
      <Pressable
        testID="native-session-instructions-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel="Toggle session instructions"
        style={styles.toggleRow}
        onPress={onToggle}
      >
        <Text style={styles.instructionsTitle}>{label}</Text>
        <Text style={styles.mutedText}>{expanded ? '▾' : '▸'}</Text>
      </Pressable>
      {expanded ? (
        <View testID="native-session-instructions-panel" style={styles.body}>
          {sources.length > 0 ? (
            <View style={styles.section}>
              <Text style={styles.sectionHeading}>Instruction files</Text>
              <View style={styles.chipRow}>
                {sources.map((source) => (
                  <View key={source} style={styles.chip}>
                    <Text style={styles.chipText}>{source}</Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}
          {instructions.systemPrompt ? (
            <View style={styles.section}>
              <Text style={styles.sectionHeading}>Appended by Farmslot at launch</Text>
              <Text selectable style={styles.fullText}>
                {instructions.systemPrompt}
              </Text>
            </View>
          ) : null}
          {instructions.truncated ? (
            <Text style={styles.mutedText}>Instructions metadata truncated.</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Memoized conversation origin header for Companion: renders the pinned collapsible
 * "Started with" opening prompt card and optional "Instructions" disclosure.
 */
export const NativeSessionOriginCard = memo(function NativeSessionOriginCard({
  openingPrompt,
  showOpeningPrompt,
  events,
  historyBefore,
  instructions,
  sessionScope,
  onReadEarlier,
}: NativeSessionOriginCardProps) {
  const [promptOpen, setPromptOpen] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);

  useEffect(() => {
    setPromptOpen(false);
    setInstructionsOpen(false);
  }, [sessionScope]);

  const togglePrompt = useCallback(() => setPromptOpen((open) => !open), []);
  const toggleInstructions = useCallback(() => setInstructionsOpen((open) => !open), []);

  const showPrompt =
    Boolean(openingPrompt) &&
    (showOpeningPrompt !== undefined
      ? showOpeningPrompt
      : shouldShowOpeningPromptBanner({ openingPrompt, events: events ?? [], historyBefore }));
  const showInstructions = hasNativeSessionInstructions(instructions) && Boolean(instructions);
  if (!showPrompt && !showInstructions) return null;

  return (
    <View style={styles.container}>
      {showPrompt && openingPrompt ? (
        <OpeningPromptSection
          prompt={openingPrompt}
          expanded={promptOpen}
          onToggle={togglePrompt}
          onReadEarlier={onReadEarlier}
        />
      ) : null}
      {showInstructions && instructions ? (
        <SessionInstructionsSection
          instructions={instructions}
          expanded={instructionsOpen}
          onToggle={toggleInstructions}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: { gap: spacing.md, marginBottom: spacing.md },
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    overflow: 'hidden',
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  badge: {
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  badgeText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '600' },
  preview: { flex: 1, color: colors.textPrimary, fontSize: fonts.sizeSm },
  instructionsTitle: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  mutedText: { color: colors.textMuted, fontSize: fonts.sizeXs },
  body: {
    borderTopColor: colors.borderSubtle,
    borderTopWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.md,
  },
  fullText: { color: colors.textPrimary, fontSize: fonts.sizeSm, lineHeight: 18 },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  actionPill: {
    borderColor: colors.borderStrong,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actionPillText: { color: colors.textPrimary, fontSize: fonts.sizeXs, fontWeight: '600' },
  section: { gap: spacing.sm },
  sectionHeading: { color: colors.textMuted, fontSize: fonts.sizeXs, fontWeight: '600' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    borderColor: colors.borderSubtle,
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  chipText: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
});
