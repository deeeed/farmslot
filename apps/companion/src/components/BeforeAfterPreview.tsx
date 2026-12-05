import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type ImageStyle,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StatusBar,
  type StyleProp,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';

import { QuickActionsModal as Modal } from '../features/quick-actions/QuickActionsModal';
import { useArtifactSource } from '../hooks/useArtifactSource';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  classifyArtifact,
  formatVisualArtifactPairLabel,
  type VisualArtifactPair,
} from '../lib/artifact-url';
import { triggerImpactLight, triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';

import { ScalePressable } from './ui/ScalePressable';
import { SegmentedControl } from './ui/SegmentedControl';
import { ArtifactImage } from './ArtifactImage';
import {
  type BeforeAfterCompareMode,
  clampWipeRatio,
  type CompareSide,
  crossedWipeMidpoint,
  formatWipePercentage,
  resolveAnnotatableSide,
  resolveCompareMode,
  supportsInteractiveImageCompare,
  toggleBlinkSide,
  WIPE_DEFAULT_RATIO,
} from './before-after-model';
import { useViewToggle } from './view-state';

interface ActiveCompareState {
  mode: BeforeAfterCompareMode;
  side: CompareSide;
  wipeRatio: number;
}

interface BeforeAfterPreviewProps<T extends ArtifactManifestEntry = ArtifactManifestEntry> {
  pair: VisualArtifactPair<T>;
  evidenceModel?: EvidenceReviewModel;
  authHeaders?: ArtifactHttpHeaders;
  onOpenArtifact?: (artifactPath: string) => void;
  onOpenBefore?: () => void;
  onOpenAfter?: () => void;
  onAnnotateSide?: (side: CompareSide) => void;
  title?: string;
  eyebrow?: string;
  hint?: string;
  imageHeight?: number;
  allowFullscreen?: boolean;
  initialSide?: CompareSide;
  initialMode?: BeforeAfterCompareMode;
  initialWipeRatio?: number;
  testIdPrefix?: string;
  playVideo?: boolean;
  onActiveStateChange?: (state: ActiveCompareState) => void;
}

/** Shared Companion renderer for every before/after evidence pair. */
export function BeforeAfterPreview<T extends ArtifactManifestEntry = ArtifactManifestEntry>({
  pair,
  evidenceModel,
  authHeaders,
  onOpenArtifact,
  onOpenBefore,
  onOpenAfter,
  onAnnotateSide,
  title = 'Before → After delta',
  eyebrow = 'Required comparison',
  hint = 'Swipe to compare',
  imageHeight = 120,
  allowFullscreen = true,
  initialSide = 'before',
  initialMode = 'swipe',
  initialWipeRatio = WIPE_DEFAULT_RATIO,
  testIdPrefix,
  playVideo = false,
  onActiveStateChange,
}: BeforeAfterPreviewProps<T>) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const fullscreenTopInset = Math.max(
    insets.top,
    Platform.OS === 'ios' ? 54 : (StatusBar.currentHeight ?? 0),
  );
  const fullscreenBottomInset = Math.max(insets.bottom, Platform.OS === 'ios' ? 10 : 0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [, refreshTransform] = useState(0);
  const [after, setAfter] = useViewToggle(
    `compare-after:${pair.before.path}:${pair.after.path}`,
    initialSide === 'after',
  );
  const side: CompareSide = after ? 'after' : 'before';
  const setSide = useCallback((value: CompareSide) => setAfter(value === 'after'), [setAfter]);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [fullscreenOpen, setFullscreenOpen] = useViewToggle(
    `compare-fullscreen:${pair.before.path}:${pair.after.path}`,
  );
  const [awaitingFullscreenDismiss, setAwaitingFullscreenDismiss] = useState(false);
  const pendingFullscreenActionRef = useRef<(() => void) | null>(null);

  const beforeType = classifyArtifact(pair.before);
  const afterType = classifyArtifact(pair.after);
  const isImagePair = supportsInteractiveImageCompare(beforeType, afterType);
  const [requestedMode, setRequestedMode] = useState<BeforeAfterCompareMode>(initialMode);
  const compareMode = resolveCompareMode(requestedMode, isImagePair);
  const [wipeRatio, setWipeRatio] = useState(() => clampWipeRatio(initialWipeRatio));
  const [fullscreenState, setFullscreenState] = useState<ActiveCompareState>(() => ({
    mode: compareMode,
    side,
    wipeRatio: clampWipeRatio(initialWipeRatio),
  }));

  useEffect(() => {
    onActiveStateChange?.({ mode: compareMode, side, wipeRatio });
  }, [compareMode, onActiveStateChange, side, wipeRatio]);

  useEffect(() => {
    if (fullscreenOpen) {
      pendingFullscreenActionRef.current = null;
    }
  }, [fullscreenOpen]);

  const comparisonLabel = formatVisualArtifactPairLabel(pair);
  const pairIdentity = `${pair.before.path}:${pair.after.path}`;
  const resolvedTestIdPrefix =
    testIdPrefix ?? `companion-before-after-${stableTestIdSuffix(pairIdentity)}`;

  const modeOptions = useMemo(
    () =>
      [
        { value: 'wipe', label: 'Wipe', testID: `${resolvedTestIdPrefix}-mode-wipe` },
        { value: 'blink', label: 'Blink', testID: `${resolvedTestIdPrefix}-mode-blink` },
        { value: 'swipe', label: 'Swipe', testID: `${resolvedTestIdPrefix}-mode-swipe` },
      ] as const,
    [resolvedTestIdPrefix],
  );

  const selectSide = (nextSide: CompareSide) => {
    setSide(nextSide);
    scrollRef.current?.scrollTo({
      x: nextSide === 'after' ? viewportWidth : 0,
      animated: true,
    });
  };

  const openSide = (target: CompareSide) => {
    setSide(target);
    if (allowFullscreen) {
      setFullscreenOpen(true);
      return;
    }
    const artifact = target === 'before' ? pair.before : pair.after;
    const callback = target === 'before' ? onOpenBefore : onOpenAfter;
    if (callback) callback();
    else onOpenArtifact?.(artifact.path);
  };

  const handleLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    setViewportWidth(width);
    if (compareMode === 'swipe' && side === 'after') {
      requestAnimationFrame(() => scrollRef.current?.scrollTo({ x: width, animated: false }));
    }
  };

  const handleScrollEnd = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (viewportWidth <= 0) return;
    setSide(event.nativeEvent.contentOffset.x >= viewportWidth / 2 ? 'after' : 'before');
  };

  const closeFullscreen = useCallback(() => {
    pendingFullscreenActionRef.current = null;
    setAwaitingFullscreenDismiss(false);
    setFullscreenOpen(false);
  }, [setFullscreenOpen]);

  const dismissFullscreenThen = useCallback(
    (open?: () => void) => {
      if (Platform.OS === 'ios' && open) {
        // Wait for UIKit to finish dismissing the fullscreen modal before opening another modal.
        pendingFullscreenActionRef.current = open;
        setAwaitingFullscreenDismiss(true);
        setFullscreenOpen(false);
        return;
      }
      pendingFullscreenActionRef.current = null;
      setAwaitingFullscreenDismiss(false);
      setFullscreenOpen(false);
      if (open) requestAnimationFrame(open);
    },
    [setFullscreenOpen],
  );

  const handleFullscreenDismiss = useCallback(() => {
    setAwaitingFullscreenDismiss(false);
    const pending = pendingFullscreenActionRef.current;
    pendingFullscreenActionRef.current = null;
    pending?.();
  }, []);

  const fullscreenAnnotateSide = resolveAnnotatableSide(
    fullscreenState.mode,
    fullscreenState.side,
    fullscreenState.wipeRatio,
  );
  const canAnnotateFullscreen =
    Boolean(onAnnotateSide) &&
    (fullscreenAnnotateSide === 'before' ? beforeType === 'image' : afterType === 'image');

  const activeHint =
    compareMode === 'wipe'
      ? 'Drag divider to wipe'
      : compareMode === 'blink'
        ? 'Tap image to blink'
        : hint;

  const shouldRenderFullscreenModal =
    allowFullscreen && (fullscreenOpen || (Platform.OS === 'ios' && awaitingFullscreenDismiss));

  return (
    <View onLayout={handleLayout} style={styles.card} testID={`${resolvedTestIdPrefix}-preview`}>
      <View style={styles.header}>
        <View style={styles.titleBlock}>
          <Text style={styles.eyebrow}>{eyebrow}</Text>
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.target} numberOfLines={1}>
            {comparisonLabel}
          </Text>
        </View>
        <Text style={styles.hint}>{activeHint}</Text>
      </View>

      {evidenceModel ? (
        <>
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            <Pressable
              onPress={() => {
                evidenceModel.setComparisonTransform({
                  ...evidenceModel.comparisonTransform,
                  scale: evidenceModel.comparisonTransform.scale - 0.25,
                });
                refreshTransform((value) => value + 1);
              }}
              accessibilityLabel="Zoom out"
            >
              <Text style={styles.title}>−</Text>
            </Pressable>
            <Text style={styles.title}>
              {Math.round(evidenceModel.comparisonTransform.scale * 100)}%
            </Text>
            <Pressable
              onPress={() => {
                evidenceModel.setComparisonTransform({
                  ...evidenceModel.comparisonTransform,
                  scale: evidenceModel.comparisonTransform.scale + 0.25,
                });
                refreshTransform((value) => value + 1);
              }}
              accessibilityLabel="Zoom in"
            >
              <Text style={styles.title}>+</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                evidenceModel.resetComparisonTransform();
                refreshTransform((value) => value + 1);
              }}
            >
              <Text style={styles.title}>Reset zoom</Text>
            </Pressable>
          </View>
          <View style={{ flexDirection: 'row', gap: spacing.sm }}>
            {(['before', 'after'] as const).map((role) => (
              <View
                key={role}
                style={{ flex: 1, overflow: 'hidden' }}
                onTouchMove={(event) => {
                  if (viewportWidth <= 0) return;
                  evidenceModel.setComparisonTransform({
                    ...evidenceModel.comparisonTransform,
                    x: event.nativeEvent.locationX / (viewportWidth / 2),
                    y: event.nativeEvent.locationY / imageHeight,
                  });
                  refreshTransform((value) => value + 1);
                }}
              >
                <Text style={styles.title}>{role === 'before' ? 'Before' : 'After'}</Text>
                <Pressable
                  onPress={() => openSide(role)}
                  testID={`${resolvedTestIdPrefix}-${role}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${role} artifact ${pair[role].path}`}
                >
                  <CompareMedia
                    artifact={pair[role]}
                    testIdPrefix={`${resolvedTestIdPrefix}-${role}`}
                    authHeaders={authHeaders}
                    height={imageHeight}
                    active={playVideo}
                    imageStyle={{
                      transform: [
                        {
                          translateX:
                            (((0.5 - evidenceModel.comparisonTransform.x) * viewportWidth) / 2) *
                            (evidenceModel.comparisonTransform.scale - 1),
                        },
                        {
                          translateY:
                            (0.5 - evidenceModel.comparisonTransform.y) *
                            imageHeight *
                            (evidenceModel.comparisonTransform.scale - 1),
                        },
                        { scale: evidenceModel.comparisonTransform.scale },
                      ],
                    }}
                  />
                </Pressable>
              </View>
            ))}
          </View>
        </>
      ) : (
        <>
          {isImagePair ? (
            <SegmentedControl
              testID={`${resolvedTestIdPrefix}-mode`}
              size="sm"
              options={modeOptions}
              value={compareMode}
              onChange={(nextMode) => {
                setRequestedMode(nextMode);
                if (nextMode === 'swipe' && viewportWidth > 0) {
                  requestAnimationFrame(() =>
                    scrollRef.current?.scrollTo({
                      x: side === 'after' ? viewportWidth : 0,
                      animated: false,
                    }),
                  );
                }
              }}
            />
          ) : null}

          {compareMode === 'swipe' ? (
            <>
              <View style={styles.segmentedControl} accessibilityRole="tablist">
                <SideTab
                  side="before"
                  selected={side === 'before'}
                  onPress={() => selectSide('before')}
                  testIdPrefix={resolvedTestIdPrefix}
                />
                <SideTab
                  side="after"
                  selected={side === 'after'}
                  onPress={() => selectSide('after')}
                  testIdPrefix={resolvedTestIdPrefix}
                />
              </View>

              <View style={styles.viewport} onLayout={handleLayout}>
                {viewportWidth > 0 ? (
                  <ScrollView
                    key={`${pairIdentity}:${initialSide}:${viewportWidth}`}
                    ref={scrollRef}
                    horizontal
                    pagingEnabled
                    nestedScrollEnabled
                    contentOffset={{ x: side === 'after' ? viewportWidth : 0, y: 0 }}
                    showsHorizontalScrollIndicator={false}
                    onMomentumScrollEnd={handleScrollEnd}
                    onScrollEndDrag={handleScrollEnd}
                  >
                    <ComparePage
                      side="before"
                      artifact={pair.before}
                      width={viewportWidth}
                      imageHeight={imageHeight}
                      authHeaders={authHeaders}
                      active={playVideo && side === 'before'}
                      onOpen={() => openSide('before')}
                      openLabel={allowFullscreen ? 'Fullscreen' : 'Open file'}
                      testIdPrefix={resolvedTestIdPrefix}
                    />
                    <ComparePage
                      side="after"
                      artifact={pair.after}
                      width={viewportWidth}
                      imageHeight={imageHeight}
                      authHeaders={authHeaders}
                      active={playVideo && side === 'after'}
                      onOpen={() => openSide('after')}
                      openLabel={allowFullscreen ? 'Fullscreen' : 'Open file'}
                      testIdPrefix={resolvedTestIdPrefix}
                    />
                  </ScrollView>
                ) : (
                  <View style={{ height: imageHeight }} />
                )}
              </View>

              <View style={styles.swipeHint}>
                <Text style={styles.swipeArrow}>‹</Text>
                <Text style={styles.swipeText}>
                  {side === 'before' ? 'Before' : 'After'} · swipe ·{' '}
                  {allowFullscreen ? 'tap for fullscreen' : 'tap to open file'}
                </Text>
                <Text style={styles.swipeArrow}>›</Text>
              </View>
            </>
          ) : compareMode === 'wipe' ? (
            <View style={styles.viewport} onLayout={handleLayout}>
              {viewportWidth > 0 ? (
                <CurtainWipeStage
                  pair={pair}
                  width={viewportWidth}
                  imageHeight={imageHeight}
                  authHeaders={authHeaders}
                  wipeRatio={wipeRatio}
                  onWipeRatioChange={setWipeRatio}
                  onOpen={() => openSide(resolveAnnotatableSide('wipe', side, wipeRatio))}
                  openLabel={allowFullscreen ? 'Fullscreen' : 'Open file'}
                  testIdPrefix={resolvedTestIdPrefix}
                />
              ) : (
                <View style={{ height: imageHeight }} />
              )}
            </View>
          ) : (
            <View style={styles.viewport} onLayout={handleLayout}>
              {viewportWidth > 0 ? (
                <BlinkCompareStage
                  pair={pair}
                  side={side}
                  width={viewportWidth}
                  imageHeight={imageHeight}
                  authHeaders={authHeaders}
                  onToggle={() => {
                    triggerSelectionHaptic();
                    setSide(toggleBlinkSide(side));
                  }}
                  onOpen={() => openSide(side)}
                  openLabel={allowFullscreen ? 'Fullscreen' : 'Open file'}
                  testIdPrefix={resolvedTestIdPrefix}
                />
              ) : (
                <View style={{ height: imageHeight }} />
              )}
            </View>
          )}
        </>
      )}
      {shouldRenderFullscreenModal ? (
        <Modal
          visible={fullscreenOpen}
          animationType="fade"
          presentationStyle="fullScreen"
          onRequestClose={closeFullscreen}
          onDismiss={handleFullscreenDismiss}
        >
          <GestureHandlerRootView style={styles.fullscreenRoot}>
            {fullscreenOpen ? (
              <View
                style={[
                  styles.fullscreen,
                  { paddingTop: fullscreenTopInset, paddingBottom: fullscreenBottomInset },
                ]}
                testID={`${resolvedTestIdPrefix}-fullscreen`}
              >
                <View style={styles.fullscreenHeader}>
                  <View style={styles.fullscreenTitleBlock}>
                    <Text style={styles.fullscreenEyebrow}>Before / After comparison</Text>
                    <Text style={styles.fullscreenTitle} numberOfLines={1}>
                      {comparisonLabel}
                    </Text>
                  </View>
                  <View style={styles.fullscreenHeaderActions}>
                    {canAnnotateFullscreen && onAnnotateSide ? (
                      <ScalePressable
                        haptic="light"
                        style={styles.annotatePill}
                        onPress={() =>
                          dismissFullscreenThen(() => onAnnotateSide(fullscreenAnnotateSide))
                        }
                        testID={`${resolvedTestIdPrefix}-fullscreen-annotate`}
                        accessibilityRole="button"
                        accessibilityLabel={`Annotate and steer ${fullscreenAnnotateSide} image`}
                      >
                        <Text style={styles.annotatePillText}>Annotate & Steer</Text>
                      </ScalePressable>
                    ) : null}
                    <Pressable
                      style={styles.closeButton}
                      onPress={closeFullscreen}
                      testID={`${resolvedTestIdPrefix}-close`}
                      accessibilityRole="button"
                      accessibilityLabel="Close before after comparison"
                    >
                      <Text style={styles.closeButtonText}>Close</Text>
                    </Pressable>
                  </View>
                </View>
                <ScrollView
                  style={styles.fullscreenBody}
                  contentContainerStyle={styles.fullscreenBodyContent}
                >
                  <BeforeAfterPreview
                    pair={pair}
                    authHeaders={authHeaders}
                    onOpenArtifact={(artifactPath) =>
                      dismissFullscreenThen(() => onOpenArtifact?.(artifactPath))
                    }
                    onOpenBefore={
                      onOpenBefore ? () => dismissFullscreenThen(onOpenBefore) : undefined
                    }
                    onOpenAfter={onOpenAfter ? () => dismissFullscreenThen(onOpenAfter) : undefined}
                    title={title}
                    eyebrow={eyebrow}
                    hint="Swipe left or right"
                    imageHeight={Math.max(
                      120,
                      windowHeight - fullscreenTopInset - fullscreenBottomInset - 230,
                    )}
                    evidenceModel={evidenceModel}
                    allowFullscreen={false}
                    playVideo
                    initialSide={side}
                    initialMode={compareMode}
                    initialWipeRatio={wipeRatio}
                    onActiveStateChange={setFullscreenState}
                    testIdPrefix={`${resolvedTestIdPrefix}-fullscreen-page`}
                  />
                </ScrollView>
              </View>
            ) : null}
          </GestureHandlerRootView>
        </Modal>
      ) : null}
    </View>
  );
}

function CurtainWipeStage<T extends ArtifactManifestEntry>({
  pair,
  width,
  imageHeight,
  authHeaders,
  wipeRatio,
  onWipeRatioChange,
  onOpen,
  openLabel,
  testIdPrefix,
}: {
  pair: VisualArtifactPair<T>;
  width: number;
  imageHeight: number;
  authHeaders?: ArtifactHttpHeaders;
  wipeRatio: number;
  onWipeRatioChange: (ratio: number) => void;
  onOpen: () => void;
  openLabel: string;
  testIdPrefix: string;
}) {
  const initialClamped = clampWipeRatio(wipeRatio);
  const ratio = useSharedValue(initialClamped);
  const startRatio = useSharedValue(initialClamped);
  const lastRatio = useSharedValue(initialClamped);
  const internalTargetRef = useRef<number | null>(null);

  useEffect(() => {
    const next = clampWipeRatio(wipeRatio);
    if (internalTargetRef.current !== null && Math.abs(internalTargetRef.current - next) < 0.001) {
      internalTargetRef.current = null;
      return;
    }
    internalTargetRef.current = null;
    ratio.value = next;
  }, [ratio, wipeRatio]);

  const commitRatio = useCallback(
    (next: number) => {
      const clamped = clampWipeRatio(next);
      internalTargetRef.current = clamped;
      onWipeRatioChange(clamped);
    },
    [onWipeRatioChange],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-8, 8])
        .failOffsetY([-12, 12])
        .onStart(() => {
          'worklet';
          startRatio.value = ratio.value;
          lastRatio.value = ratio.value;
          runOnJS(triggerSelectionHaptic)();
        })
        .onUpdate((event) => {
          'worklet';
          if (width <= 0) return;
          const next = clampWipeRatio(startRatio.value + event.translationX / width);
          if (crossedWipeMidpoint(lastRatio.value, next)) {
            runOnJS(triggerImpactLight)();
          }
          lastRatio.value = next;
          ratio.value = next;
        })
        .onEnd(() => {
          'worklet';
          runOnJS(commitRatio)(ratio.value);
        }),
    [commitRatio, lastRatio, ratio, startRatio, width],
  );

  const afterClipStyle = useAnimatedStyle(() => ({
    width: Math.max(0, (1 - ratio.value) * width),
  }));

  const dividerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: ratio.value * width }],
  }));

  const snapTo = (target: number) => {
    const clamped = clampWipeRatio(target);
    internalTargetRef.current = clamped;
    ratio.value = withTiming(clamped, { duration: 160 });
    onWipeRatioChange(clamped);
  };

  return (
    <View style={styles.interactiveCard}>
      <GestureDetector gesture={pan}>
        <View
          style={[styles.wipeStage, { width, height: imageHeight }]}
          testID={`${testIdPrefix}-wipe-stage`}
          accessibilityLabel="Before and after curtain wipe slider"
        >
          <ArtifactImage
            artifact={pair.before}
            uri={pair.before.url}
            authHeaders={authHeaders}
            style={[styles.wipeBaseImage, { width, height: imageHeight }]}
            resizeMode="contain"
          />
          <Animated.View
            pointerEvents="none"
            style={[styles.wipeAfterClip, { height: imageHeight }, afterClipStyle]}
          >
            <ArtifactImage
              artifact={pair.after}
              uri={pair.after.url}
              authHeaders={authHeaders}
              style={[styles.wipeAfterImage, { width, height: imageHeight }]}
              resizeMode="contain"
            />
          </Animated.View>
          <Animated.View
            pointerEvents="none"
            style={[styles.wipeDividerTrack, { height: imageHeight }, dividerStyle]}
          >
            <View style={styles.wipeDividerLine} />
            <View style={styles.wipeHandle}>
              <Text style={styles.wipeHandleGlyph}>⇄</Text>
            </View>
          </Animated.View>
          <View pointerEvents="none" style={[styles.cornerBadge, styles.cornerBadgeLeft]}>
            <View style={[styles.cornerDot, { backgroundColor: colors.statusWarn }]} />
            <Text style={[styles.cornerBadgeText, { color: colors.statusWarn }]}>BEFORE</Text>
          </View>
          <View pointerEvents="none" style={[styles.cornerBadge, styles.cornerBadgeRight]}>
            <View style={[styles.cornerDot, { backgroundColor: colors.statusOk }]} />
            <Text style={[styles.cornerBadgeText, { color: colors.statusOk }]}>AFTER</Text>
          </View>
        </View>
      </GestureDetector>
      <View style={styles.interactiveFooter}>
        <ScalePressable
          haptic="selection"
          style={styles.miniActionPill}
          onPress={() => snapTo(WIPE_DEFAULT_RATIO)}
          testID={`${testIdPrefix}-wipe-center`}
          accessibilityRole="button"
          accessibilityLabel="Center wipe divider at 50 percent"
        >
          <Text style={styles.miniActionText}>Split {formatWipePercentage(wipeRatio)}</Text>
        </ScalePressable>
        <ScalePressable
          haptic="selection"
          style={styles.miniOpenPill}
          onPress={onOpen}
          testID={`${testIdPrefix}-wipe-open`}
          accessibilityRole="button"
          accessibilityLabel={openLabel}
        >
          <Text style={styles.openLabel}>{openLabel}</Text>
        </ScalePressable>
      </View>
    </View>
  );
}

function BlinkCompareStage<T extends ArtifactManifestEntry>({
  pair,
  side,
  width,
  imageHeight,
  authHeaders,
  onToggle,
  onOpen,
  openLabel,
  testIdPrefix,
}: {
  pair: VisualArtifactPair<T>;
  side: CompareSide;
  width: number;
  imageHeight: number;
  authHeaders?: ArtifactHttpHeaders;
  onToggle: () => void;
  onOpen: () => void;
  openLabel: string;
  testIdPrefix: string;
}) {
  const isBefore = side === 'before';
  const tone = isBefore ? colors.statusWarn : colors.statusOk;
  return (
    <View style={styles.interactiveCard}>
      <Pressable
        onPress={onToggle}
        style={[styles.blinkStage, { width, height: imageHeight }]}
        testID={`${testIdPrefix}-blink-stage`}
        accessibilityRole="button"
        accessibilityLabel={`Blink compare showing ${side}. Tap to toggle.`}
      >
        <View
          pointerEvents="none"
          style={[styles.blinkLayer, { opacity: isBefore ? 1 : 0 }]}
          testID={isBefore ? `${testIdPrefix}-blink-active-before` : undefined}
        >
          <ArtifactImage
            artifact={pair.before}
            uri={pair.before.url}
            authHeaders={authHeaders}
            style={{ width, height: imageHeight }}
            resizeMode="contain"
          />
        </View>
        <View
          pointerEvents="none"
          style={[styles.blinkLayer, { opacity: isBefore ? 0 : 1 }]}
          testID={!isBefore ? `${testIdPrefix}-blink-active-after` : undefined}
        >
          <ArtifactImage
            artifact={pair.after}
            uri={pair.after.url}
            authHeaders={authHeaders}
            style={{ width, height: imageHeight }}
            resizeMode="contain"
          />
        </View>
        <View
          pointerEvents="none"
          style={[styles.cornerBadge, styles.cornerBadgeLeft, { borderColor: tone + '88' }]}
        >
          <View style={[styles.cornerDot, { backgroundColor: tone }]} />
          <Text style={[styles.cornerBadgeText, { color: tone }]}>
            {isBefore ? 'BEFORE' : 'AFTER'}
          </Text>
        </View>
      </Pressable>
      <View style={styles.interactiveFooter}>
        <ScalePressable
          haptic="selection"
          style={[styles.blinkPill, { borderColor: tone + '66', backgroundColor: tone + '18' }]}
          onPress={onToggle}
          testID={`${testIdPrefix}-blink-toggle`}
          accessibilityRole="button"
          accessibilityLabel={`Blink toggle, currently ${side}`}
        >
          <View style={[styles.cornerDot, { backgroundColor: tone }]} />
          <Text style={[styles.blinkPillText, { color: tone }]}>
            Blink: {isBefore ? 'Before' : 'After'}
          </Text>
        </ScalePressable>
        <ScalePressable
          haptic="selection"
          style={styles.miniOpenPill}
          onPress={onOpen}
          testID={`${testIdPrefix}-blink-open`}
          accessibilityRole="button"
          accessibilityLabel={openLabel}
        >
          <Text style={styles.openLabel}>{openLabel}</Text>
        </ScalePressable>
      </View>
    </View>
  );
}

function stableTestIdSuffix(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function SideTab({
  side,
  selected,
  onPress,
  testIdPrefix,
}: {
  side: CompareSide;
  selected: boolean;
  onPress: () => void;
  testIdPrefix: string;
}) {
  const before = side === 'before';
  const tone = before ? colors.statusWarn : colors.statusOk;
  return (
    <Pressable
      style={[styles.sideTab, selected && { backgroundColor: tone + '22', borderColor: tone }]}
      onPress={onPress}
      testID={`${testIdPrefix}-tab-${side}`}
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      accessibilityLabel={`Show ${side} evidence`}
    >
      <Text style={[styles.sideTabText, { color: selected ? tone : colors.textMuted }]}>
        {before ? 'Before' : 'After'}
      </Text>
      <View
        style={[styles.sideDot, { backgroundColor: tone }]}
        testID={selected ? `${testIdPrefix}-selected-${side}` : undefined}
      />
    </Pressable>
  );
}

function ComparePage<T extends ArtifactManifestEntry>({
  side,
  artifact,
  width,
  imageHeight,
  authHeaders,
  active,
  onOpen,
  openLabel,
  testIdPrefix,
}: {
  side: CompareSide;
  artifact: T & { url: string };
  width: number;
  imageHeight: number;
  authHeaders?: ArtifactHttpHeaders;
  active: boolean;
  onOpen: () => void;
  openLabel: string;
  testIdPrefix: string;
}) {
  const tone = side === 'before' ? colors.statusWarn : colors.statusOk;
  return (
    <Pressable
      style={[styles.page, { borderColor: tone + '66', width }]}
      onPress={onOpen}
      testID={`${testIdPrefix}-${side}`}
      accessibilityRole="button"
      accessibilityLabel={`Open ${side} artifact ${artifact.path}`}
    >
      <CompareMedia
        artifact={artifact}
        authHeaders={authHeaders}
        height={imageHeight}
        active={active}
      />
      <View style={styles.pageFooter}>
        <Text style={[styles.pageLabel, { color: tone }]}>{side}</Text>
        <Text style={styles.path} numberOfLines={1}>
          {artifact.path.split('/').pop() ?? artifact.path}
        </Text>
        <Text style={styles.openLabel}>{openLabel}</Text>
      </View>
    </Pressable>
  );
}

export function CompareMedia<T extends ArtifactManifestEntry>({
  artifact,
  authHeaders,
  height,
  active,
  imageStyle,
  testIdPrefix,
}: {
  artifact: T & { url: string };
  authHeaders?: ArtifactHttpHeaders;
  height: number;
  active: boolean;
  imageStyle?: StyleProp<ImageStyle>;
  testIdPrefix?: string;
}) {
  const mediaType = classifyArtifact(artifact);
  if (mediaType === 'video') {
    return active ? (
      <ComparisonVideo artifact={artifact} authHeaders={authHeaders} height={height} />
    ) : (
      <View
        testID={testIdPrefix ? `${testIdPrefix}-video` : undefined}
        style={[styles.document, { height }]}
      >
        <Text style={styles.documentKind}>VIDEO</Text>
      </View>
    );
  }
  if (mediaType === 'image') {
    return (
      <ArtifactImage
        artifact={artifact}
        uri={artifact.url}
        authHeaders={authHeaders}
        style={[styles.media, { height }, imageStyle]}
        resizeMode="contain"
      />
    );
  }
  return (
    <View style={[styles.document, { height }]}>
      <Text style={styles.documentKind}>{mediaType.toUpperCase()}</Text>
    </View>
  );
}

function ComparisonVideo<T extends ArtifactManifestEntry>({
  artifact,
  authHeaders,
  height,
}: {
  artifact: T & { url: string };
  authHeaders?: ArtifactHttpHeaders;
  height: number;
}) {
  const source = useArtifactSource(artifact.url, authHeaders, artifact.sha256);
  const player = useVideoPlayer(source);
  return (
    <VideoView
      player={player}
      style={[styles.media, { height }]}
      nativeControls
      fullscreenOptions={{ enable: true }}
      contentFit="contain"
    />
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgInput,
    borderColor: colors.accent + '33',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    overflow: 'hidden',
    padding: spacing.sm,
  },
  header: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  titleBlock: { flex: 1 },
  eyebrow: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    marginTop: 2,
    textTransform: 'uppercase',
  },
  target: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    marginTop: 2,
  },
  hint: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  segmentedControl: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    flexDirection: 'row',
    padding: 3,
  },
  sideTab: {
    alignItems: 'center',
    borderColor: 'transparent',
    borderRadius: radii.sm,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    justifyContent: 'center',
    minHeight: 32,
    paddingHorizontal: spacing.sm,
  },
  sideTabText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  sideDot: { borderRadius: 999, height: 5, width: 5 },
  viewport: {
    borderRadius: radii.md,
    overflow: 'hidden',
    width: '100%',
  },
  interactiveCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    overflow: 'hidden',
  },
  wipeStage: {
    backgroundColor: colors.bgBase,
    overflow: 'hidden',
    position: 'relative',
  },
  wipeBaseImage: {
    backgroundColor: colors.bgBase,
  },
  wipeAfterClip: {
    overflow: 'hidden',
    position: 'absolute',
    right: 0,
    top: 0,
  },
  wipeAfterImage: {
    backgroundColor: colors.bgBase,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  wipeDividerTrack: {
    alignItems: 'center',
    justifyContent: 'center',
    left: -18,
    position: 'absolute',
    top: 0,
    width: 36,
  },
  wipeDividerLine: {
    backgroundColor: colors.accent,
    bottom: 0,
    position: 'absolute',
    top: 0,
    width: 2,
  },
  wipeHandle: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent,
    borderRadius: 16,
    borderWidth: 2,
    height: 32,
    justifyContent: 'center',
    width: 32,
  },
  wipeHandleGlyph: {
    color: colors.accent,
    fontSize: fonts.sizeMd,
    fontWeight: '900',
  },
  blinkStage: {
    backgroundColor: colors.bgBase,
    overflow: 'hidden',
    position: 'relative',
  },
  blinkLayer: {
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  cornerBadge: {
    alignItems: 'center',
    backgroundColor: 'rgba(10, 10, 18, 0.78)',
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 1,
    position: 'absolute',
    top: spacing.sm + 2,
  },
  cornerBadgeLeft: {
    left: spacing.sm + 2,
  },
  cornerBadgeRight: {
    right: spacing.sm + 2,
  },
  cornerDot: {
    borderRadius: 999,
    height: 6,
    width: 6,
  },
  cornerBadgeText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.6,
  },
  interactiveFooter: {
    alignItems: 'center',
    borderColor: colors.borderSubtle,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  miniActionPill: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  miniActionText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  blinkPill: {
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  blinkPillText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  miniOpenPill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs + 2,
  },
  page: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    overflow: 'hidden',
  },
  media: {
    backgroundColor: colors.bgInput,
    width: '100%',
  },
  document: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    justifyContent: 'center',
    width: '100%',
  },
  documentKind: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  pageFooter: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  pageLabel: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  path: {
    color: colors.textMuted,
    flex: 1,
    fontSize: fonts.sizeXs,
  },
  openLabel: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  swipeHint: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
  },
  swipeArrow: {
    color: colors.accent,
    fontSize: fonts.sizeMd,
    fontWeight: '900',
  },
  swipeText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  fullscreenRoot: {
    flex: 1,
  },
  fullscreen: {
    backgroundColor: colors.bgBase,
    flex: 1,
    gap: spacing.md,
    padding: spacing.md,
  },
  fullscreenHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  fullscreenHeaderActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  fullscreenBody: { flex: 1 },
  fullscreenBodyContent: { flexGrow: 1 },
  fullscreenTitleBlock: { flex: 1 },
  fullscreenEyebrow: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  fullscreenTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
    marginTop: 2,
  },
  annotatePill: {
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
  },
  annotatePillText: {
    color: colors.bgBase,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  closeButton: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  closeButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
});
