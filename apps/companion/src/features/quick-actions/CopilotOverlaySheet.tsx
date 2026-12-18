import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { copilotDisplayName } from '@farmslot/protocol';
import type { SharedViewLink } from '@farmslot/protocol/surfaces/view-links';

import { LocalViewStateProvider } from '../../components/view-state';
import {
  type CompanionCopilotQuickAskChip,
  type CompanionCopilotScreenContext,
  formatMessageWithScreenContext,
} from '../../lib/copilot-screen-context';
import { colors } from '../../lib/theme';
import { copilotStatusLine } from '../copilot/copilot-status';
import { useCopilotController } from '../copilot/use-copilot-controller';
import {
  NativeConversation,
  type NativeQuickSendRequest,
} from '../native-conversation/NativeConversation';

import { quickActionsStyles as styles } from './quick-actions.styles';

interface OverlayErrorBoundaryProps {
  children: React.ReactNode;
  onExpandFullView: () => void;
  onClose: () => void;
}

interface OverlayErrorBoundaryState {
  errorMessage: string | null;
}

export class CopilotOverlayErrorBoundary extends React.Component<
  OverlayErrorBoundaryProps,
  OverlayErrorBoundaryState
> {
  override state: OverlayErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): OverlayErrorBoundaryState {
    return {
      errorMessage: error instanceof Error && error.message ? error.message : 'Unexpected error',
    };
  }

  override componentDidCatch(error: Error): void {
    console.warn('[copilot-overlay] render error:', error.message);
  }

  private readonly handleRetry = () => {
    this.setState({ errorMessage: null });
  };

  override render() {
    if (!this.state.errorMessage) return this.props.children;
    return (
      <View testID="companion-copilot-overlay-error" style={styles.statusCard}>
        <Ionicons name="alert-circle-outline" size={28} color={colors.statusFail} />
        <Text style={styles.statusCardTitle}>Co-Pilot overlay paused</Text>
        <Text style={styles.statusCardBody}>{this.state.errorMessage}</Text>
        <View style={styles.statusCardActions}>
          <Pressable
            testID="companion-copilot-overlay-error-retry"
            accessibilityRole="button"
            onPress={this.handleRetry}
            style={styles.statusPrimaryButton}
          >
            <Text style={styles.statusPrimaryButtonText}>Retry</Text>
          </Pressable>
          <Pressable
            testID="companion-copilot-overlay-error-expand"
            accessibilityRole="button"
            onPress={this.props.onExpandFullView}
            style={styles.statusSecondaryButton}
          >
            <Text style={styles.statusSecondaryButtonText}>Full view ↗</Text>
          </Pressable>
          <Pressable
            testID="companion-copilot-overlay-error-close"
            accessibilityRole="button"
            onPress={this.props.onClose}
            style={styles.statusSecondaryButton}
          >
            <Text style={styles.statusSecondaryButtonText}>Close</Text>
          </Pressable>
        </View>
      </View>
    );
  }
}

export interface CopilotOverlaySheetProps {
  access: 'farm' | 'native' | 'none';
  screenContext: CompanionCopilotScreenContext;
  link: SharedViewLink;
  feedback: string;
  autoStartVoice: boolean;
  hasScreenVoiceOverride: boolean;
  onClose: () => void;
  onExpandFullView: () => void;
  onCopyLink: () => void;
  onShareLink: () => void;
  onOpenSettings: () => void;
  onOpenQuickAsksSettings?: () => void;
  onFallbackVoice: () => void;
}

/**
 * Lazily mounted inside FloatingQuickActions' Modal ONLY while open.
 * Never mounts background Co-Pilot or NativeConversation sessions when closed.
 */
export function CopilotOverlaySheet({
  access,
  screenContext,
  link,
  feedback,
  autoStartVoice,
  hasScreenVoiceOverride,
  onClose,
  onExpandFullView,
  onCopyLink,
  onShareLink,
  onOpenSettings,
  onOpenQuickAsksSettings,
  onFallbackVoice,
}: CopilotOverlaySheetProps) {
  const insets = useSafeAreaInsets();
  const isFarm = access === 'farm';
  const copilot = useCopilotController(isFarm);
  const vm = copilot.viewModel;
  const native = isFarm ? vm.runtime?.nativeSession : undefined;
  const [attachContext, setAttachContext] = useState(true);
  const [voiceTriggerSeq, setVoiceTriggerSeq] = useState(0);
  const [quickSendRequest, setQuickSendRequest] = useState<NativeQuickSendRequest | undefined>(
    undefined,
  );
  const quickSendSeqRef = useRef(0);
  const autoVoiceConsumedRef = useRef(false);

  useEffect(() => {
    if (!autoStartVoice || autoVoiceConsumedRef.current) return;
    if (!native) return;
    autoVoiceConsumedRef.current = true;
    setVoiceTriggerSeq((current) => current + 1);
  }, [autoStartVoice, native]);

  const formatOutgoing = useCallback(
    (text: string) => formatMessageWithScreenContext(text, screenContext, attachContext),
    [attachContext, screenContext],
  );

  const handleQuickAskPress = useCallback((chip: CompanionCopilotQuickAskChip) => {
    const seq = ++quickSendSeqRef.current;
    setQuickSendRequest({ text: chip.prompt, seq });
  }, []);

  const handleVoiceActionPress = useCallback(() => {
    if (hasScreenVoiceOverride || !isFarm || !native) {
      onFallbackVoice();
      return;
    }
    setVoiceTriggerSeq((current) => current + 1);
  }, [hasScreenVoiceOverride, isFarm, native, onFallbackVoice]);

  const available = link.status === 'available';
  const showUrlSettingsAction =
    link.status === 'unavailable' &&
    (link.reason === 'web-url-unset' || link.reason === 'invalid-web-url');

  return (
    <View style={styles.overlayContainer}>
      <Pressable
        testID="companion-copilot-overlay-backdrop"
        style={[StyleSheet.absoluteFill, styles.backdrop]}
        onPress={onClose}
        accessibilityLabel="Close quick actions"
      />
      <KeyboardAvoidingView
        style={styles.overlayAvoiding}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        pointerEvents="box-none"
      >
        <View
          testID="companion-copilot-overlay-sheet"
          style={[styles.overlaySheet, { marginBottom: Math.max(12, insets.bottom) }]}
        >
          <View style={styles.sheetHandle} />

          {/* Header: Title, Live Screen Context Pill, Full View, Close */}
          <View style={styles.overlayHeader}>
            <View style={styles.overlayTitleRow}>
              <View style={styles.overlayTitleBadge}>
                <Ionicons name="sparkles" size={15} color={colors.accent} />
                <Text style={styles.overlayTitle}>{copilotDisplayName(vm.runtime)}</Text>
              </View>
              <Pressable
                testID="companion-copilot-context-toggle"
                accessibilityRole="button"
                accessibilityLabel={
                  attachContext
                    ? `Screen context attached: ${screenContext.chipLabel}. Tap to detach.`
                    : `Screen context detached. Tap to attach ${screenContext.chipLabel}.`
                }
                onPress={() => setAttachContext((current) => !current)}
                style={[
                  styles.contextPill,
                  attachContext ? styles.contextPillActive : styles.contextPillDetached,
                ]}
              >
                <Ionicons
                  name={attachContext ? 'location-outline' : 'add-circle-outline'}
                  size={12}
                  color={attachContext ? colors.accent : colors.textSecondary}
                />
                <Text
                  testID="companion-copilot-context-label"
                  numberOfLines={1}
                  style={[
                    styles.contextPillText,
                    attachContext ? styles.contextPillTextActive : styles.contextPillTextDetached,
                  ]}
                >
                  {attachContext ? screenContext.chipLabel : 'Attach screen'}
                </Text>
                {attachContext ? (
                  <Ionicons name="close" size={12} color={colors.textSecondary} />
                ) : null}
              </Pressable>
            </View>

            <View style={styles.overlayHeaderActions}>
              {isFarm ? (
                <Pressable
                  testID="companion-copilot-overlay-expand"
                  accessibilityRole="button"
                  accessibilityLabel="Expand to full Co-Pilot view"
                  onPress={onExpandFullView}
                  style={styles.headerActionButton}
                >
                  <Text style={styles.headerActionText}>Full view ↗</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="companion-copilot-overlay-close"
                accessibilityRole="button"
                accessibilityLabel="Close Co-Pilot overlay"
                onPress={onClose}
                style={styles.headerCloseButton}
              >
                <Ionicons name="close" size={17} color={colors.textPrimary} />
              </Pressable>
            </View>
          </View>

          {/* Compact horizontal Quick Actions strip (preserves existing testIDs & accessibility) */}
          <View style={styles.quickStrip}>
            <Pressable
              testID="companion-copy-view-link"
              accessibilityRole="button"
              accessibilityState={{ disabled: !available }}
              disabled={!available}
              onPress={onCopyLink}
              style={[styles.quickChip, !available && styles.disabled]}
            >
              <Ionicons name="copy-outline" size={14} color={colors.textPrimary} />
              <Text style={styles.quickChipLabel}>Copy link</Text>
            </Pressable>
            <Pressable
              testID="companion-share-view-link"
              accessibilityRole="button"
              accessibilityState={{ disabled: !available }}
              disabled={!available}
              onPress={onShareLink}
              style={[styles.quickChip, !available && styles.disabled]}
            >
              <Ionicons name="share-outline" size={14} color={colors.textPrimary} />
              <Text style={styles.quickChipLabel}>Share</Text>
            </Pressable>
            <Pressable
              testID="companion-quick-voice"
              accessibilityRole="button"
              onPress={handleVoiceActionPress}
              style={styles.quickChip}
            >
              <Ionicons name="mic-outline" size={14} color={colors.textPrimary} />
              <Text style={styles.quickChipLabel}>Voice</Text>
            </Pressable>
            {showUrlSettingsAction ? (
              <Pressable
                testID="companion-share-settings"
                accessibilityRole="button"
                onPress={onOpenSettings}
                style={styles.quickChip}
              >
                <Ionicons name="link-outline" size={14} color={colors.accent} />
                <Text style={styles.quickChipLabel}>Set Command Center URL</Text>
              </Pressable>
            ) : null}
          </View>

          {link.status === 'unavailable' ? (
            <Text testID="companion-share-unavailable" style={styles.reason}>
              {link.message}
            </Text>
          ) : null}
          {feedback ? (
            <Text
              testID="companion-share-feedback"
              accessibilityLiveRegion="polite"
              style={styles.feedback}
            >
              {feedback}
            </Text>
          ) : null}

          {/* Screen-aware quick-ask chips when live Co-Pilot session is available */}
          {isFarm && native ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.quickAskRow}
              style={styles.quickAskScroll}
            >
              {screenContext.quickAsks.map((chip) => (
                <Pressable
                  key={chip.id}
                  testID={`companion-copilot-quick-ask-${chip.id}`}
                  accessibilityRole="button"
                  onPress={() => handleQuickAskPress(chip)}
                  style={styles.quickAskChip}
                >
                  <Ionicons name="sparkles-outline" size={12} color={colors.accent} />
                  <Text style={styles.quickAskChipText}>{chip.label}</Text>
                </Pressable>
              ))}
              <Pressable
                testID="companion-copilot-quick-asks-settings"
                accessibilityRole="button"
                accessibilityLabel="Configure Quick Asks"
                onPress={onOpenQuickAsksSettings ?? onOpenSettings}
                style={styles.quickAskConfigChip}
              >
                <Ionicons name="settings-outline" size={13} color={colors.textSecondary} />
              </Pressable>
            </ScrollView>
          ) : null}

          {/* Embedded Live Co-Pilot Conversation or Graceful Availability State */}
          <View style={styles.overlayBody}>
            {!isFarm ? (
              <View testID="companion-copilot-overlay-unavailable" style={styles.statusCard}>
                <Ionicons name="cloud-offline-outline" size={28} color={colors.textSecondary} />
                <Text style={styles.statusCardTitle}>Co-Pilot unavailable</Text>
                <Text style={styles.statusCardBody}>
                  Co-Pilot requires a farm gateway connection. Quick actions above remain available
                  for this screen.
                </Text>
              </View>
            ) : native ? (
              <CopilotOverlayErrorBoundary onExpandFullView={onExpandFullView} onClose={onClose}>
                <LocalViewStateProvider>
                  <NativeConversation
                    embedded
                    transparentBackground
                    disableKeyboardAvoiding
                    hideWatchToggle
                    hideQuickAsks
                    suppressSharedViewSelection
                    bottomSafeArea={false}
                    onBeforeNavigateCard={onClose}
                    formatOutgoingMessage={formatOutgoing}
                    voiceTriggerSeq={voiceTriggerSeq}
                    quickSendRequest={quickSendRequest}
                    params={{
                      sessionId: native.sessionId,
                      executionNodeId: native.executionNodeId,
                      consumeSharedIntake: false,
                    }}
                  />
                </LocalViewStateProvider>
              </CopilotOverlayErrorBoundary>
            ) : (
              <View testID="companion-copilot-overlay-status" style={styles.statusCard}>
                {vm.loading ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Ionicons name="sparkles-outline" size={28} color={colors.accent} />
                )}
                <Text style={styles.statusCardTitle}>
                  {copilotStatusLine(vm.runtime, vm.connected, vm.loading)}
                </Text>
                <Text style={styles.statusCardBody}>
                  {vm.connected
                    ? 'Start Co-Pilot in Command Center or open the full Co-Pilot tab to configure Always-On orchestration.'
                    : 'Reconnect to your farm gateway to chat with Co-Pilot.'}
                </Text>
                {vm.error ? <Text style={styles.statusCardError}>{vm.error}</Text> : null}
                <View style={styles.statusCardActions}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={onExpandFullView}
                    style={styles.statusPrimaryButton}
                  >
                    <Text style={styles.statusPrimaryButtonText}>Open Co-Pilot ↗</Text>
                  </Pressable>
                  {vm.error && vm.connected ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={vm.loading}
                      onPress={() => void copilot.actions.refresh()}
                      style={styles.statusSecondaryButton}
                    >
                      <Text style={styles.statusSecondaryButtonText}>Retry</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}
