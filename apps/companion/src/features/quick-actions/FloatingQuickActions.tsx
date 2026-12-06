import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Modal, Platform, Pressable, Share } from 'react-native';
import { GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated from 'react-native-reanimated';

import { mergeViewStateParams } from '@farmslot/protocol';
import {
  type CompanionViewLocation,
  resolveSharedViewLink,
} from '@farmslot/protocol/surfaces/view-links';

import { GatewayConnectionIndicator } from '../../components/GatewayConnectionIndicator';
import { getCompanionEnvironment } from '../../lib/app-environment';
import {
  buildCompanionCopilotScreenContext,
  isFullCopilotRoute,
} from '../../lib/copilot-screen-context';
import { quickVoiceLocation } from '../../lib/quick-actions';
import { colors } from '../../lib/theme';
import { buildWorkspaceCopilotDraftForRoute } from '../../lib/workspace-copilot';
import { useConnectionStore } from '../../store/connection';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { useFilterStore } from '../../store/filters';
import { useQuickAsksStore } from '../../store/quick-asks';
import { useRunFilterStore } from '../../store/run-filters';

import { CompactQuickActionsSheet } from './CompactQuickActionsSheet';
import { CopilotOverlaySheet } from './CopilotOverlaySheet';
import { quickActionsStyles as styles } from './quick-actions.styles';
import { useQuickActions } from './QuickActionsProvider';
import { useFloatingActionPosition } from './use-floating-action-position';

function sameLocationParams(
  left?: CompanionViewLocation['params'],
  right?: CompanionViewLocation['params'],
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => {
    const a = left[key];
    const b = right[key];
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((value, index) => value === b[index]);
    }
    return false;
  });
}

export function FloatingQuickActions({
  selection,
  beforeVoice,
}: {
  selection?: CompanionViewLocation;
  beforeVoice?: () => void;
}) {
  const actions = useQuickActions();
  const { pathname, params } = actions.currentRoute;
  const router = useRouter();
  const composerHeight =
    actions.composerInset?.scope === actions.scope &&
    actions.composerInset.routeKey === actions.routeKey
      ? actions.composerInset.height
      : 0;
  const position = useFloatingActionPosition(pathname, composerHeight);
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const profiles = useConnectionStore((state) => state.profiles);
  const access = useConnectionStore((state) => state.workspaceAccess);
  const copilotEnabled = useFeatureFlagsStore((state) => state.flags.copilot);
  const copilotOverlayEnabled = useFeatureFlagsStore((state) => state.flags.copilotOverlay);
  const quickAskConfig = useQuickAsksStore((state) => state.config);
  const filters = useFilterStore((state) => state.filters);
  const runFilters = useRunFilterStore((state) => state.filters);
  const base = profiles.find((profile) => profile.id === profileId)?.commandCenterUrl;
  const appScheme = getCompanionEnvironment().appScheme;
  const [open, setOpen] = useState(false);
  const [autoStartVoice, setAutoStartVoice] = useState(false);
  const [feedback, setFeedback] = useState('');
  const longPressed = useRef(false);
  const lastResetContextRef = useRef<{
    routeKey: string;
    scope: string;
    viewLocation: CompanionViewLocation | undefined;
    filters: typeof filters;
    runFilters: typeof runFilters;
    selectionPathname: string | undefined;
    selectionParams: CompanionViewLocation['params'] | undefined;
    base: string | undefined;
  } | null>(null);
  const currentView =
    actions.viewSelection?.scope === actions.scope && actions.viewSelection.ownerPath === pathname
      ? actions.viewSelection.location
      : { pathname, params };
  const source = selection ?? currentView;
  const voiceSource = quickVoiceLocation(
    { pathname, params },
    selection?.pathname === '/unmapped-overlay' ? currentView : source,
  );
  const selected = useMemo(
    () => ({
      ...source,
      params: mergeViewStateParams(params, source.params),
      projects: filters.projects,
      machines: filters.machines,
      runFilters,
    }),
    [source, params, filters, runFilters],
  );
  const link = useMemo(
    () => resolveSharedViewLink({ companion: selected }, base, appScheme),
    [selected, base, appScheme],
  );
  const screenContext = useMemo(
    () =>
      buildCompanionCopilotScreenContext({
        pathname: voiceSource.pathname,
        params: voiceSource.params,
        filters,
        runFilters,
        sharedViewUrl: link.status === 'available' ? link.url : undefined,
        quickAskConfig,
      }),
    [filters, link, quickAskConfig, runFilters, voiceSource.params, voiceSource.pathname],
  );

  const hasRegisteredVoiceTarget = Boolean(
    actions.voiceTarget &&
    actions.voiceTarget.scope === actions.scope &&
    actions.voiceTarget.routeKey === actions.routeKey,
  );
  const hasScreenVoiceOverride = hasRegisteredVoiceTarget || /terminal/.test(pathname);
  const onFullCopilotScreen = isFullCopilotRoute(pathname) && !selection;

  useEffect(() => {
    const prev = lastResetContextRef.current;
    const next = {
      routeKey: actions.routeKey,
      scope: actions.scope,
      viewLocation: actions.viewSelection?.location,
      filters,
      runFilters,
      selectionPathname: selection?.pathname,
      selectionParams: selection?.params,
      base,
    };
    lastResetContextRef.current = next;
    if (
      prev &&
      prev.routeKey === next.routeKey &&
      prev.scope === next.scope &&
      prev.viewLocation === next.viewLocation &&
      prev.filters === next.filters &&
      prev.runFilters === next.runFilters &&
      prev.selectionPathname === next.selectionPathname &&
      prev.base === next.base &&
      sameLocationParams(prev.selectionParams, next.selectionParams)
    ) {
      return;
    }
    setOpen(false);
    setAutoStartVoice(false);
    setFeedback('');
  }, [
    actions.routeKey,
    actions.scope,
    actions.viewSelection?.location,
    base,
    filters,
    runFilters,
    selection?.params,
    selection?.pathname,
  ]);

  const closeOverlay = useCallback(() => {
    setOpen(false);
    setAutoStartVoice(false);
  }, []);

  const openOverlay = useCallback((withVoice: boolean) => {
    setFeedback('');
    setAutoStartVoice(withVoice);
    setOpen(true);
  }, []);

  const fallbackVoice = useCallback(() => {
    closeOverlay();
    beforeVoice?.();
    const target = actions.voiceTarget;
    if (target?.scope === actions.scope && target.routeKey === actions.routeKey) {
      target.invoke();
      return;
    }
    if (/terminal/.test(pathname)) {
      Alert.alert('Voice unavailable', 'Open a connected terminal to use voice.');
      return;
    }
    const context = buildWorkspaceCopilotDraftForRoute(voiceSource.pathname, voiceSource.params);
    if (access === 'native') {
      Alert.alert(
        'Voice unavailable',
        `Co-Pilot voice requires a farm gateway.\n\nPending instruction\n${context}`,
      );
      return;
    }
    actions.beginCopilotVoice(context);
  }, [access, actions, beforeVoice, closeOverlay, pathname, voiceSource]);

  const handleLongPress = useCallback(() => {
    const target = actions.voiceTarget;
    if (target?.scope === actions.scope && target.routeKey === actions.routeKey) {
      closeOverlay();
      beforeVoice?.();
      target.invoke();
      return;
    }
    if (/terminal/.test(pathname)) {
      Alert.alert('Voice unavailable', 'Open a connected terminal to use voice.');
      return;
    }
    if (!copilotOverlayEnabled) {
      if (copilotEnabled && access === 'farm') {
        fallbackVoice();
        return;
      }
      openOverlay(false);
      return;
    }
    if (access !== 'farm') {
      fallbackVoice();
      return;
    }
    openOverlay(true);
  }, [
    access,
    actions,
    beforeVoice,
    closeOverlay,
    copilotEnabled,
    copilotOverlayEnabled,
    fallbackVoice,
    openOverlay,
    pathname,
  ]);

  const copy = useCallback(async () => {
    if (link.status !== 'available') return;
    try {
      await Clipboard.setStringAsync(link.url);
      setFeedback('Link copied');
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Unable to copy this link.');
    }
  }, [link]);

  const share = useCallback(async () => {
    if (link.status !== 'available') return;
    try {
      await Share.share(Platform.OS === 'ios' ? { url: link.url } : { message: link.url });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Unable to share this link.');
    }
  }, [link]);

  const expandToFullCopilot = useCallback(() => {
    closeOverlay();
    beforeVoice?.();
    if (!copilotEnabled) return;
    router.push('/(tabs)/copilot');
  }, [beforeVoice, closeOverlay, copilotEnabled, router]);

  const openSettings = useCallback(() => {
    closeOverlay();
    router.push('/settings');
  }, [closeOverlay, router]);

  const openQuickAsksSettings = useCallback(() => {
    closeOverlay();
    router.push({ pathname: '/(tabs)/settings', params: { sheet: 'quick-asks' } });
  }, [closeOverlay, router]);

  // Never stack the Co-Pilot overlay button on top of the standalone full-screen Co-Pilot tab.
  if (onFullCopilotScreen) return null;

  const fabAccessibilityLabel = copilotOverlayEnabled
    ? 'Co-Pilot & quick actions'
    : 'Quick actions';
  const fabAccessibilityHint = copilotOverlayEnabled
    ? 'Open Co-Pilot overlay for this screen. Hold for voice.'
    : hasRegisteredVoiceTarget
      ? 'Open quick actions for this screen. Hold for voice.'
      : 'Open quick actions for this screen.';

  const floatingFab = (
    <Animated.View
      pointerEvents={open ? 'none' : 'auto'}
      accessibilityElementsHidden={open}
      importantForAccessibility={open ? 'no-hide-descendants' : 'auto'}
      style={[styles.floating, position.animatedStyle, open && { opacity: 0 }]}
    >
      <GestureDetector gesture={position.panGesture}>
        <Pressable
          testID="companion-quick-actions"
          accessibilityRole="button"
          accessibilityLabel={fabAccessibilityLabel}
          accessibilityHint={fabAccessibilityHint}
          accessibilityActions={[
            {
              name: 'activate',
              label: copilotOverlayEnabled ? 'Open Co-Pilot overlay' : 'Open quick actions',
            },
            ...(copilotOverlayEnabled || hasRegisteredVoiceTarget || copilotEnabled
              ? [{ name: 'longpress', label: 'Voice' }]
              : []),
          ]}
          onAccessibilityAction={(event) =>
            event.nativeEvent.actionName === 'longpress' ? handleLongPress() : openOverlay(false)
          }
          onPressIn={() => {
            longPressed.current = false;
          }}
          onPress={() => {
            if (!longPressed.current) {
              openOverlay(false);
            }
          }}
          onLongPress={() => {
            longPressed.current = true;
            handleLongPress();
          }}
          disabled={actions.handoffPending || !pathname}
          style={styles.button}
        >
          <Ionicons
            name={copilotOverlayEnabled ? 'sparkles' : 'ellipsis-horizontal'}
            size={22}
            color={colors.bgBase}
          />
        </Pressable>
      </GestureDetector>
    </Animated.View>
  );

  // On iOS, QuickActionsRoot renders inside FullWindowOverlay (a separate UIWindow outside the
  // app root GestureHandlerRootView), so only that top-level overlay needs its own gesture root.
  const needsOverlayGestureRoot = Platform.OS === 'ios' && !selection;

  return (
    <>
      {needsOverlayGestureRoot ? (
        <GestureHandlerRootView pointerEvents="box-none" style={styles.floatingOverlayRoot}>
          {floatingFab}
        </GestureHandlerRootView>
      ) : (
        floatingFab
      )}
      <Modal visible={open} transparent animationType="fade" onRequestClose={closeOverlay}>
        <GestureHandlerRootView style={styles.modalRoot}>
          {open ? (
            copilotOverlayEnabled ? (
              <CopilotOverlaySheet
                access={access}
                screenContext={screenContext}
                link={link}
                feedback={feedback}
                autoStartVoice={autoStartVoice}
                hasScreenVoiceOverride={hasScreenVoiceOverride}
                onClose={closeOverlay}
                onExpandFullView={expandToFullCopilot}
                onCopyLink={() => void copy()}
                onShareLink={() => void share()}
                onOpenSettings={openSettings}
                onOpenQuickAsksSettings={openQuickAsksSettings}
                onFallbackVoice={fallbackVoice}
              />
            ) : (
              <CompactQuickActionsSheet
                screenLabel={screenContext.chipLabel}
                link={link}
                feedback={feedback}
                hasVoiceTarget={hasRegisteredVoiceTarget}
                copilotEnabled={copilotEnabled}
                onClose={closeOverlay}
                onCopyLink={() => void copy()}
                onShareLink={() => void share()}
                onVoice={fallbackVoice}
                onOpenCopilot={expandToFullCopilot}
              />
            )
          ) : null}
          {Platform.OS === 'android' ? <GatewayConnectionIndicator inModal /> : null}
        </GestureHandlerRootView>
      </Modal>
    </>
  );
}
