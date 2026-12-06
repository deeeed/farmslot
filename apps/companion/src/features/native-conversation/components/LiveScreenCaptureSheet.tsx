import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { type ArtifactHttpHeaders, artifactSource } from '../../../lib/artifact-url';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import type { RecentRecipeFrame } from '../live-capture-sources-model';

export interface LiveScreenCaptureSheetProps {
  visible: boolean;
  hasLiveSlot: boolean;
  capturingLive: boolean;
  recentFrames: readonly RecentRecipeFrame[];
  artifactAuthHeaders?: ArtifactHttpHeaders;
  onCaptureLive: () => void;
  onSelectFrame: (frame: RecentRecipeFrame) => void;
  onClose: () => void;
  onDismiss?: () => void;
}

export function LiveScreenCaptureSheet({
  visible,
  hasLiveSlot,
  capturingLive,
  recentFrames,
  artifactAuthHeaders,
  onCaptureLive,
  onSelectFrame,
  onClose,
  onDismiss,
}: LiveScreenCaptureSheetProps) {
  const insets = useSafeAreaInsets();

  // Keep <Modal> mounted so iOS UIKit fires `onDismiss` cleanly before a follow-up modal opens,
  // but skip reconciling the inner sheet subtree while closed.
  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      onRequestClose={onClose}
      onDismiss={onDismiss}
    >
      {visible ? (
        <Pressable style={styles.backdrop} onPress={onClose}>
          <Pressable
            testID="companion-live-capture-sheet"
            style={[
              styles.sheet,
              { paddingBottom: Math.max(spacing.xl, insets.bottom + spacing.md) },
            ]}
            onPress={(event) => event.stopPropagation()}
          >
            <View style={styles.header}>
              <View style={styles.headerCopy}>
                <Text style={styles.title}>Capture &amp; Annotate Screen</Text>
                <Text style={styles.subtitle}>
                  Grab the live app screen or pick a recent recipe frame to pin visual feedback.
                </Text>
              </View>
              <Pressable
                testID="companion-live-capture-sheet-close"
                accessibilityRole="button"
                accessibilityLabel="Close screen capture sheet"
                style={styles.closeBtn}
                onPress={onClose}
              >
                <Ionicons name="close" size={18} color={colors.textSecondary} />
              </Pressable>
            </View>

            {hasLiveSlot ? (
              <ScalePressable
                testID="companion-live-capture-sheet-live"
                accessibilityRole="button"
                accessibilityLabel="Capture Live App Screen"
                haptic="light"
                disabled={capturingLive}
                style={[styles.liveCard, capturingLive && styles.disabled]}
                onPress={onCaptureLive}
              >
                <View style={styles.liveIconWrap}>
                  {capturingLive ? (
                    <ActivityIndicator size="small" color={colors.bgBase} />
                  ) : (
                    <Ionicons name="scan-outline" size={22} color={colors.bgBase} />
                  )}
                </View>
                <View style={styles.liveCardText}>
                  <Text style={styles.liveCardTitle}>
                    {capturingLive ? 'Capturing live screen…' : 'Capture Live App Screen'}
                  </Text>
                  <Text style={styles.liveCardHint}>
                    Grab current Simulator, Android, or Chrome Extension frame right now
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={colors.accent} />
              </ScalePressable>
            ) : null}

            {recentFrames.length > 0 ? (
              <View style={styles.framesSection}>
                <Text style={styles.sectionLabel}>
                  Latest Recipe Frames ({recentFrames.length})
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  testID="companion-live-capture-sheet-frames"
                  contentContainerStyle={styles.framesStrip}
                >
                  {recentFrames.map((frame, index) => (
                    <ScalePressable
                      key={frame.key}
                      testID={`companion-live-capture-frame-${index}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Annotate ${frame.label}`}
                      haptic="selection"
                      scaleTo={0.96}
                      style={styles.frameCard}
                      onPress={() => onSelectFrame(frame)}
                    >
                      <Image
                        source={artifactSource(frame.uri, artifactAuthHeaders)}
                        style={styles.frameThumb}
                        resizeMode="cover"
                      />
                      <Text style={styles.frameLabel} numberOfLines={1}>
                        {frame.label}
                      </Text>
                      {frame.sourceLabel ? (
                        <Text style={styles.frameMeta} numberOfLines={1}>
                          {frame.sourceLabel}
                        </Text>
                      ) : null}
                    </ScalePressable>
                  ))}
                </ScrollView>
              </View>
            ) : null}
          </Pressable>
        </Pressable>
      ) : null}
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0, 0, 0, 0.58)',
  },
  sheet: {
    backgroundColor: colors.bgSurface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    borderTopWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    gap: spacing.lg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  headerCopy: {
    flex: 1,
    gap: 2,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '800',
  },
  subtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: radii.pill,
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md + 2,
  },
  liveIconWrap: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveCardText: {
    flex: 1,
    gap: 2,
  },
  liveCardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  liveCardHint: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  disabled: {
    opacity: 0.5,
  },
  framesSection: {
    gap: spacing.sm,
  },
  sectionLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  framesStrip: {
    gap: spacing.md,
    paddingBottom: spacing.xs,
  },
  frameCard: {
    width: 112,
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
    borderRadius: radii.md,
    overflow: 'hidden',
    paddingBottom: spacing.xs + 2,
  },
  frameThumb: {
    width: 112,
    height: 152,
    backgroundColor: colors.bgBase,
  },
  frameLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.xs + 2,
  },
  frameMeta: {
    color: colors.textMuted,
    fontSize: 10,
    paddingHorizontal: spacing.sm,
  },
});
