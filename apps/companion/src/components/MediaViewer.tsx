import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  StatusBar,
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
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  evidenceRecordingRevision,
  type EvidenceReviewModel,
  type EvidenceReviewPlaybackEffect,
  formatEvidenceReviewVideoTime,
  loadRecordingEvidenceReview,
  restoreRecordingTimeMs,
} from '@farmslot/adapter-sdk/evidence';
import { viewScopedIntegerField, viewToggleMapField } from '@farmslot/protocol';
import { createSha256 } from '@farmslot/protocol/client-cache';
import type { SharedRunArtifactSelection } from '@farmslot/protocol/surfaces/view-links';

import { QuickActionsModal as Modal } from '../features/quick-actions/QuickActionsModal';
import { useArtifactSource } from '../hooks/useArtifactSource';
import { recordingAcceptanceReview } from '../lib/acceptance-evidence';
import {
  type ArtifactHttpHeaders,
  type ArtifactMediaType,
  classifyArtifact,
} from '../lib/artifact-url';
import {
  evidenceClaimPlayback,
  evidenceRecordingForPath,
  evidenceViewerSessionItems,
  mediaShareView,
} from '../lib/evidence-media-items';
import { gatewayFetch } from '../lib/gateway-http-auth';
import { observeRecordingAnchor, type RecordingAnchor } from '../lib/media-share-view';
import {
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_RANGE,
  textPreviewChunks,
  textPreviewTotalBytes,
} from '../lib/text-preview';
import { colors, fonts, radii, spacing, tabularNums } from '../lib/theme';
import {
  type LoadedVideoSource,
  observeLoadedVideoReady,
  type RecordingSeekIdentity,
  sameRecordingSeek,
  videoSourceLoadDurationMs,
} from '../lib/video-source-load';

import { ScalePressable } from './ui/ScalePressable';
import { ArtifactImage } from './ArtifactImage';
import { type EvidenceAcceptanceReview, EvidenceAcOverlay } from './EvidenceAcOverlay';
import { RecordingTimeline } from './RecordingTimeline';
import { useViewChoice } from './view-state';

/** Room for the player's native controls (time, progress, settings) at the video's foot. */
const NATIVE_CONTROLS_CLEARANCE = 84;

export interface MediaViewerItem {
  uri: string;
  title?: string;
  /** Second caption line, e.g. the verdict of the criterion this evidence proves. */
  detail?: string;
  /** `document` renders the file as text. */
  mediaType?: ArtifactMediaType;
  authHeaders?: ArtifactHttpHeaders;
  path?: string;
  sha256?: string;
  bundleDigest?: string;
  timelinePath?: string;
  resolveArtifactUrl?: (path: string) => string;
  evidenceModel?: EvidenceReviewModel;
  initialTraceIndex?: number;
  sharedArtifact?: SharedRunArtifactSelection;
  /** The recorded evidence this item opened on; verdicts over it need the same evidence. */
  evidenceKey?: string | null;
}

type TimelineViewCallback = (uri: string, artifact?: SharedRunArtifactSelection) => void;

interface MediaViewerProps {
  visible: boolean;
  uri: string | null;
  items?: MediaViewerItem[];
  initialIndex?: number;
  onClose: () => void;
  onDismiss?: () => void;
  onAnnotate?: (item: MediaViewerItem) => void;
  authHeaders?: ArtifactHttpHeaders;
  testID?: string;
  /**
   * The run's criteria over a recording, to move between and judge. Read live, unlike the
   * items the viewer keeps while open: verdicts must show, and act on, the current evidence.
   */
  acceptance?: EvidenceAcceptanceReview;
}

export function MediaViewer({
  visible,
  uri,
  items,
  initialIndex = 0,
  onClose,
  onDismiss,
  onAnnotate,
  authHeaders,
  testID,
  acceptance,
}: MediaViewerProps) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const topInset = Math.max(
    insets.top,
    Platform.OS === 'ios' ? 54 : (StatusBar.currentHeight ?? 0),
  );
  const bottomInset = Math.max(insets.bottom, Platform.OS === 'ios' ? 10 : 0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const suppliedItems: MediaViewerItem[] = items?.length
    ? items
    : uri
      ? [{ uri, authHeaders }]
      : [];
  const openingItems = evidenceViewerSessionItems(suppliedItems, uri, authHeaders);
  const session = useRef({ visible: false, uri, items: openingItems });
  // Background metadata refreshes cannot replace the package being reviewed.
  if (visible && (!session.current.visible || session.current.uri !== uri))
    session.current = { visible, uri, items: openingItems };
  session.current.visible = visible;
  const viewerItems = visible ? session.current.items : suppliedItems;
  const requestedIndex = uri ? viewerItems.findIndex((item) => item.uri === uri) : initialIndex;
  const clampedInitialIndex = Math.max(
    0,
    Math.min(requestedIndex >= 0 ? requestedIndex : initialIndex, viewerItems.length - 1),
  );
  const mediaSource = useMemo(() => {
    const artifact = viewerItems[clampedInitialIndex]?.sharedArtifact;
    let identity: string;
    if (artifact) identity = JSON.stringify([artifact.runId, artifact.recipeRunId, artifact.path]);
    else {
      const source = new URL(
        viewerItems[clampedInitialIndex]?.uri ?? uri ?? '',
        'https://media.invalid',
      );
      source.username = '';
      source.password = '';
      for (const key of ['token', 'password', 'code']) source.searchParams.delete(key);
      identity = source.href;
    }
    const hash = createSha256();
    hash.update(new TextEncoder().encode(identity));
    return hash.hex();
  }, [uri, clampedInitialIndex, viewerItems]);
  const [selectedIndex, setCurrentIndex] = useViewChoice(
    viewScopedIntegerField('mediaIndex', 'mediaSource', mediaSource, clampedInitialIndex),
  );
  const currentIndex = Math.max(0, Math.min(selectedIndex, viewerItems.length - 1));
  const closeViewer = () => {
    setCurrentIndex(clampedInitialIndex);
    onClose();
  };
  const [zoomedUri, setZoomedUri] = useState<string | null>(null);
  const [changedVideoItems, setChangedVideoItems] = useState<ReadonlySet<string>>(() => new Set());
  const [sharedTimeline, setSharedTimeline] = useState<{
    uri: string;
    artifact: SharedRunArtifactSelection;
  }>();
  const updateSharedTimeline: TimelineViewCallback = useCallback((uri, artifact) => {
    setSharedTimeline((previous) =>
      artifact ? { uri, artifact } : previous?.uri === uri ? undefined : previous,
    );
  }, []);
  const markVideoSelectionChanged = useCallback(
    (uri: string) => {
      updateSharedTimeline(uri);
      setChangedVideoItems((previous) =>
        previous.has(uri) ? previous : new Set(previous).add(uri),
      );
    },
    [updateSharedTimeline],
  );
  useEffect(() => {
    if (!visible) {
      setChangedVideoItems(new Set());
      setSharedTimeline(undefined);
    }
  }, [visible]);

  useEffect(() => {
    if (!visible || viewerItems.length === 0) return;
    setZoomedUri(null);
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ x: currentIndex * width, animated: false });
    });
  }, [clampedInitialIndex, visible, viewerItems.length, width]);

  const isOpen = visible && viewerItems.length > 0;
  const [awaitingDismiss, setAwaitingDismiss] = useState(false);
  useEffect(() => {
    if (isOpen && Platform.OS === 'ios' && onDismiss) {
      setAwaitingDismiss(true);
    }
  }, [isOpen, onDismiss]);
  const handleDismiss = useCallback(() => {
    setAwaitingDismiss(false);
    onDismiss?.();
  }, [onDismiss]);

  if (!isOpen && !(Platform.OS === 'ios' && awaitingDismiss && onDismiss)) return null;

  const goToIndex = (nextIndex: number) => {
    const next = Math.max(0, Math.min(nextIndex, viewerItems.length - 1));
    setCurrentIndex(next);
    setZoomedUri(null);
    scrollRef.current?.scrollTo({ x: next * width, animated: true });
  };

  const current = viewerItems[currentIndex];
  const currentMediaType = current
    ? (current.mediaType ?? classifyArtifact(current.title ?? current.uri))
    : null;
  const canAnnotateCurrent = Boolean(onAnnotate && current && currentMediaType === 'image');
  const mediaHeight = Math.max(180, height - topInset - bottomInset - 140);
  const timelineArtifact =
    sharedTimeline?.uri === current?.uri ? sharedTimeline?.artifact : undefined;

  return (
    <Modal
      visible={isOpen}
      transparent
      animationType="fade"
      onRequestClose={closeViewer}
      onDismiss={handleDismiss}
      sharedView={
        isOpen
          ? mediaShareView(
              timelineArtifact ?? current?.sharedArtifact,
              !timelineArtifact && Boolean(current && changedVideoItems.has(current.uri)),
            )
          : undefined
      }
    >
      {isOpen ? (
        <GestureHandlerRootView style={styles.modalRoot}>
          <SafeAreaView style={styles.backdrop} testID={testID}>
            <ScrollView
              ref={scrollRef}
              horizontal
              pagingEnabled
              scrollEnabled={!zoomedUri}
              showsHorizontalScrollIndicator={false}
              onMomentumScrollEnd={(event) => {
                setCurrentIndex(Math.round(event.nativeEvent.contentOffset.x / width));
                setZoomedUri(null);
              }}
            >
              {viewerItems.map((item, index) => (
                <View key={item.uri} style={[styles.slide, { width }]}>
                  <MediaSlide
                    isActive={currentIndex === index}
                    item={{ ...item, authHeaders: item.authHeaders ?? authHeaders }}
                    width={width}
                    height={mediaHeight}
                    panEnabled={zoomedUri === item.uri}
                    onZoomChange={(zoomed) => setZoomedUri(zoomed ? item.uri : null)}
                    onViewSelectionChange={markVideoSelectionChanged}
                    onTimelineViewChange={updateSharedTimeline}
                    acceptance={acceptance}
                  />
                </View>
              ))}
            </ScrollView>
            <View style={[styles.captionBar, { top: topInset + 12 }]} pointerEvents="box-none">
              <Text
                style={styles.captionText}
                numberOfLines={current?.evidenceModel?.selection?.claimId ? undefined : 1}
                testID={testID ? `${testID}-title` : undefined}
              >
                {current?.title ?? 'Evidence'}
              </Text>
              {/* A recording showing the criteria overlay names its current criterion in the pill. */}
              {current?.detail &&
              !(
                acceptance &&
                current.evidenceModel &&
                evidenceRecordingForPath(current.evidenceModel, current.path)
              ) ? (
                <Text
                  style={styles.detailText}
                  numberOfLines={2}
                  testID={testID ? `${testID}-detail` : undefined}
                >
                  {current.detail}
                </Text>
              ) : null}
              <Text style={styles.indexText} testID={testID ? `${testID}-index` : undefined}>
                {currentIndex + 1}/{viewerItems.length}
              </Text>
            </View>
            {(viewerItems.length > 1 || (canAnnotateCurrent && current)) && (
              <View
                style={[
                  styles.bottomDock,
                  { bottom: bottomInset + 24 },
                  viewerItems.length <= 1 && styles.bottomDockCentered,
                ]}
                pointerEvents="box-none"
              >
                {viewerItems.length > 1 ? (
                  <ScalePressable
                    haptic="selection"
                    style={[styles.navButton, currentIndex === 0 && styles.navButtonDisabled]}
                    disabled={currentIndex === 0}
                    onPress={() => goToIndex(currentIndex - 1)}
                  >
                    <Text style={styles.navText}>Prev</Text>
                  </ScalePressable>
                ) : null}
                {canAnnotateCurrent && current ? (
                  <ScalePressable
                    haptic="light"
                    scaleTo={0.96}
                    style={styles.annotatePill}
                    accessibilityRole="button"
                    accessibilityLabel={`Annotate ${current.title ?? 'image'}`}
                    onPress={() =>
                      onAnnotate?.({ ...current, authHeaders: current.authHeaders ?? authHeaders })
                    }
                    testID={testID ? `${testID}-annotate` : 'companion-media-viewer-annotate'}
                  >
                    <Text style={styles.annotatePillText}>Annotate & Steer</Text>
                  </ScalePressable>
                ) : null}
                {viewerItems.length > 1 ? (
                  <ScalePressable
                    haptic="selection"
                    style={[
                      styles.navButton,
                      currentIndex === viewerItems.length - 1 && styles.navButtonDisabled,
                    ]}
                    disabled={currentIndex === viewerItems.length - 1}
                    onPress={() => goToIndex(currentIndex + 1)}
                  >
                    <Text style={styles.navText}>Next</Text>
                  </ScalePressable>
                ) : null}
              </View>
            )}
            <View style={[styles.topActions, { top: topInset + 12 }]} pointerEvents="box-none">
              <Pressable
                style={styles.closeButton}
                onPress={closeViewer}
                testID={testID ? `${testID}-close` : undefined}
              >
                <Text style={styles.closeText}>Close</Text>
              </Pressable>
            </View>
          </SafeAreaView>
        </GestureHandlerRootView>
      ) : null}
    </Modal>
  );
}

function MediaSlide({
  isActive,
  item,
  width,
  height,
  panEnabled,
  onZoomChange,
  onViewSelectionChange,
  onTimelineViewChange,
  acceptance,
}: {
  isActive: boolean;
  item: MediaViewerItem;
  width: number;
  height: number;
  panEnabled?: boolean;
  onZoomChange?: (zoomed: boolean) => void;
  onViewSelectionChange: (uri: string) => void;
  onTimelineViewChange: TimelineViewCallback;
  acceptance?: EvidenceAcceptanceReview;
}) {
  const mediaType = item.mediaType ?? classifyArtifact(item.title ?? item.uri);
  if (mediaType === 'document') {
    return (
      <TextSlide
        uri={item.uri}
        width={width}
        height={height}
        authHeaders={item.authHeaders}
        isActive={isActive}
      />
    );
  }
  if (mediaType === 'video') {
    if (!isActive) return <View style={[styles.media, { width, height }]} />;
    return (
      <FullscreenVideo
        item={item}
        width={width}
        height={height}
        onViewSelectionChange={onViewSelectionChange}
        onTimelineViewChange={onTimelineViewChange}
        acceptance={acceptance}
      />
    );
  }
  return (
    <ZoomableImage
      uri={item.uri}
      artifact={{ path: item.path ?? '', sha256: item.sha256 }}
      width={width}
      height={height}
      authHeaders={item.authHeaders}
      isActive={isActive}
      panEnabled={Boolean(panEnabled)}
      onZoomChange={onZoomChange}
    />
  );
}

function ZoomableImage({
  uri,
  artifact,
  width,
  height,
  authHeaders,
  isActive,
  panEnabled,
  onZoomChange,
}: {
  uri: string;
  artifact: { path: string; sha256?: string };
  width: number;
  height: number;
  authHeaders?: ArtifactHttpHeaders;
  isActive: boolean;
  panEnabled: boolean;
  onZoomChange?: (zoomed: boolean) => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const onZoomChangeRef = useRef(onZoomChange);

  useEffect(() => {
    onZoomChangeRef.current = onZoomChange;
  }, [onZoomChange]);

  const notifyZoomChange = useCallback((zoomed: boolean) => {
    onZoomChangeRef.current?.(zoomed);
  }, []);

  useEffect(() => {
    scale.value = 1;
    savedScale.value = 1;
    translateX.value = 0;
    translateY.value = 0;
    savedTranslateX.value = 0;
    savedTranslateY.value = 0;
    notifyZoomChange(false);
  }, [height, isActive, notifyZoomChange, uri, width]);

  const clampTranslation = (value: number, scaledSize: number) => {
    'worklet';
    const limit = Math.max(0, (scaledSize * (scale.value - 1)) / 2);
    return Math.max(-limit, Math.min(limit, value));
  };

  const pinch = Gesture.Pinch()
    .onBegin(() => {
      savedScale.value = scale.value;
    })
    .onUpdate((event) => {
      scale.value = Math.max(1, Math.min(savedScale.value * event.scale, 4));
      translateX.value = clampTranslation(translateX.value, width);
      translateY.value = clampTranslation(translateY.value, height);
    })
    .onEnd(() => {
      if (scale.value <= 1.02) {
        scale.value = withTiming(1);
        translateX.value = withTiming(0);
        translateY.value = withTiming(0);
        savedScale.value = 1;
        savedTranslateX.value = 0;
        savedTranslateY.value = 0;
        runOnJS(notifyZoomChange)(false);
        return;
      }
      savedScale.value = scale.value;
      runOnJS(notifyZoomChange)(true);
    });

  const pan = Gesture.Pan()
    .enabled(panEnabled)
    .minDistance(2)
    .onBegin(() => {
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    })
    .onUpdate((event) => {
      if (scale.value <= 1.02) return;
      translateX.value = clampTranslation(savedTranslateX.value + event.translationX, width);
      translateY.value = clampTranslation(savedTranslateY.value + event.translationY, height);
    })
    .onEnd(() => {
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    });

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      const nextScale = scale.value > 1.02 ? 1 : 2;
      scale.value = withTiming(nextScale);
      savedScale.value = nextScale;
      translateX.value = withTiming(0);
      translateY.value = withTiming(0);
      savedTranslateX.value = 0;
      savedTranslateY.value = 0;
      runOnJS(notifyZoomChange)(nextScale > 1);
    });

  const gesture = Gesture.Simultaneous(doubleTap, pinch, pan);
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[styles.media, { width, height }, animatedStyle]}>
        <ArtifactImage
          artifact={artifact}
          uri={uri}
          authHeaders={authHeaders}
          style={[styles.media, { width, height }]}
          resizeMode="contain"
        />
      </Animated.View>
    </GestureDetector>
  );
}

function FullscreenVideo({
  item,
  width,
  height,
  onViewSelectionChange,
  onTimelineViewChange,
  acceptance,
}: {
  item: MediaViewerItem;
  width: number;
  height: number;
  onViewSelectionChange: (uri: string) => void;
  onTimelineViewChange: TimelineViewCallback;
  acceptance?: EvidenceAcceptanceReview;
}) {
  const [model, setModel] = useState<EvidenceReviewModel | null>(item.evidenceModel ?? null);
  const [openGroups, setOpenGroups] = useViewChoice(viewToggleMapField('mediaGroups'));
  const groupScrolls = useRef(new Map<string, ScrollViewInstance>());
  const focusedFailures = useRef(new Set<string>());
  const [error, setError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [uri, setUri] = useState(item.uri);
  const resumePlayback = useRef(Boolean(item.evidenceModel?.selection?.clips.length));
  const [videoPath, setVideoPath] = useState('');
  const [durationMs, setDurationMs] = useState(0);
  const [loadedSource, setLoadedSource] = useState<LoadedVideoSource | null>(null);
  const [, updateSelection] = useState(0);
  const source = useArtifactSource(uri, item.authHeaders, item.sha256);
  const player = useVideoPlayer(source, (value) => {
    value.timeUpdateEventInterval = 0.1;
    value.bufferOptions = { preferredForwardBufferDuration: 2, maxBufferBytes: 4 * 1024 * 1024 };
  });

  useEffect(() => {
    const abort = new AbortController();
    let active = true;
    setError(null);
    setPlaybackError(null);
    setUri(item.uri);
    const load = async () => {
      const read =
        item.evidenceModel ??
        (item.path && item.sha256 && item.timelinePath && item.resolveArtifactUrl
          ? await loadRecordingEvidenceReview({
              videoPath: item.path,
              videoDigest: item.sha256,
              timelinePath: item.timelinePath,
              readJson: async (path) => {
                const response = await gatewayFetch(
                  item.resolveArtifactUrl!(path),
                  item.authHeaders,
                  { signal: abort.signal },
                );
                if (!response.ok)
                  throw new Error(`Recording evidence could not be read (${response.status}).`);
                return response.json();
              },
            })
          : null);
      if (!active) return;
      if (read && item.initialTraceIndex !== undefined && !read.selection?.claimId)
        read.selectOccurrence(item.initialTraceIndex);
      const recording = read ? evidenceRecordingForPath(read, item.path) : undefined;
      if (read?.selection?.clips.length && recording) {
        const index = read.selection.clips.findIndex(
          (clip) => clip.videoPath === recording.videoPath,
        );
        if (index >= 0 && read.playback.clip?.videoPath !== recording.videoPath)
          read.cueClip(index);
      }
      setDurationMs(0);
      setVideoPath(recording?.videoPath ?? '');
      setModel(read);
    };
    void load().catch((failure: unknown) => {
      // Unmount cancels owned metadata reads; active failures remain visible in the viewer.
      if (active) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => {
      active = false;
      abort.abort();
    };
  }, [
    item.uri,
    item.path,
    item.sha256,
    item.timelinePath,
    item.evidenceModel,
    item.initialTraceIndex,
    item.resolveArtifactUrl,
    item.authHeaders,
  ]);

  const recordingPath =
    model && videoPath
      ? item.path && model.recordingForPath(item.path)?.videoPath === videoPath
        ? item.path
        : model.artifactPath(videoPath)
      : undefined;
  const recordingRevision = model && evidenceRecordingRevision(model, recordingPath);
  const timelineScope = JSON.stringify([recordingPath, recordingRevision]);
  const [timelinePage, setTimelinePage] = useViewChoice(
    viewScopedIntegerField('reviewTimeline', 'mediaTimelineSource', timelineScope, -1),
  );
  const timelineTimeField = useMemo(
    () => viewScopedIntegerField('mediaTimelineAt', 'mediaTimelineAnchor', timelineScope, -1),
    [timelineScope],
  );
  const [timelineAt, setTimelineAt] = useViewChoice(timelineTimeField);
  const sharedOwner = item.sharedArtifact;
  const [criterionId, setCriterionId] = useState(sharedOwner?.criterionId);
  const seekIdentity = useMemo<RecordingSeekIdentity>(
    () => ({ player, sourceUri: source.uri, recording: timelineScope, atMs: timelineAt }),
    [player, source.uri, timelineScope, timelineAt],
  );
  const activeSeek = useRef(seekIdentity);
  activeSeek.current = seekIdentity;
  const [confirmedAnchor, setConfirmedAnchor] = useState<RecordingSeekIdentity | null>(null);
  const trackedAnchor = useRef<(RecordingAnchor & { identity: RecordingSeekIdentity }) | null>(
    null,
  );
  const savedTimelineAt = useRef(timelineAt);
  savedTimelineAt.current = timelineAt;
  const invalidateTimelineAnchor = useCallback(() => {
    if (trackedAnchor.current || savedTimelineAt.current >= 0) {
      trackedAnchor.current = null;
      setConfirmedAnchor(null);
      setTimelineAt(-1);
    }
    onViewSelectionChange(item.uri);
  }, [item.uri, onViewSelectionChange, setTimelineAt]);
  useEffect(() => {
    const artifact =
      sharedOwner &&
      criterionId &&
      recordingPath &&
      recordingRevision &&
      timelinePage >= 0 &&
      (timelineAt < 0 || sameRecordingSeek(confirmedAnchor, seekIdentity))
        ? {
            ...sharedOwner,
            criterionId,
            path: recordingPath,
            recordingReview: {
              revision: recordingRevision,
              page: timelinePage,
              atMs: timelineAt >= 0 ? timelineAt : undefined,
            },
          }
        : undefined;
    onTimelineViewChange(item.uri, artifact);
    return () => onTimelineViewChange(item.uri);
  }, [
    seekIdentity,
    confirmedAnchor,
    criterionId,
    item.uri,
    onTimelineViewChange,
    recordingPath,
    recordingRevision,
    sharedOwner,
    timelineAt,
    timelinePage,
  ]);
  const appliedTimelineSeek = useRef<RecordingSeekIdentity | null>(null);
  useEffect(() => {
    if (timelineAt < 0 || !recordingRevision) {
      appliedTimelineSeek.current = null;
      trackedAnchor.current = null;
      return;
    }
    return observeLoadedVideoReady(player, source.uri, loadedSource, (loadedDurationMs) => {
      if (
        !sameRecordingSeek(seekIdentity, activeSeek.current) ||
        sameRecordingSeek(appliedTimelineSeek.current, seekIdentity)
      )
        return;
      const seek = restoreRecordingTimeMs(timelineAt, loadedDurationMs);
      if (seek === null) {
        setTimelineAt(-1);
        return;
      }
      appliedTimelineSeek.current = seekIdentity;
      setConfirmedAnchor(null);
      onViewSelectionChange(item.uri);
      resumePlayback.current = false;
      model?.clearSelection();
      const previousMs = player.currentTime * 1000;
      player.pause();
      player.currentTime = seek / 1000;
      trackedAnchor.current = { identity: seekIdentity, requestedMs: seek, previousMs };
      updateSelection((value) => value + 1);
    });
  }, [
    seekIdentity,
    item.uri,
    loadedSource,
    model,
    onViewSelectionChange,
    player,
    recordingRevision,
    setTimelineAt,
    source.uri,
    timelineAt,
  ]);

  useEffect(() => {
    const currentAnchor = () => {
      const anchor = trackedAnchor.current;
      return anchor &&
        sameRecordingSeek(anchor.identity, seekIdentity) &&
        sameRecordingSeek(seekIdentity, activeSeek.current)
        ? anchor
        : null;
    };
    const state = player.addListener('playingChange', ({ isPlaying }) => {
      if (isPlaying && currentAnchor()) invalidateTimelineAnchor();
    });
    const position = player.addListener('timeUpdate', ({ currentTime }) => {
      const anchor = currentAnchor();
      if (!anchor) return;
      const sample = currentTime * 1000;
      const observed = observeRecordingAnchor(anchor, player.playing, sample);
      if (observed === 'moved') {
        invalidateTimelineAnchor();
      } else if (observed === 'confirmed' && anchor.observedMs === undefined) {
        anchor.observedMs = sample;
        setConfirmedAnchor(anchor.identity);
      }
    });
    return () => {
      state.remove();
      position.remove();
    };
  }, [invalidateTimelineAnchor, player, seekIdentity]);

  const applyPlayback = useCallback(
    (effect: EvidenceReviewPlaybackEffect) => {
      if (effect.sourceChanged && effect.clip && effect.clip.videoPath !== videoPath) {
        invalidateTimelineAnchor();
        if (!item.resolveArtifactUrl || !model) {
          setError('The recording source has no artifact URL resolver.');
          player.pause();
          return;
        }
        resumePlayback.current = resumePlayback.current || player.playing;
        setUri(item.resolveArtifactUrl(model.artifactPath(effect.clip.videoPath)));
        setVideoPath(effect.clip.videoPath);
        return;
      }
      if (effect.pause) {
        resumePlayback.current = false;
        player.pause();
      }
      if (effect.seekMs !== null && player.status === 'readyToPlay')
        player.currentTime = effect.seekMs / 1000;
    },
    [invalidateTimelineAnchor, item.resolveArtifactUrl, model, player, videoPath],
  );

  useEffect(() => {
    let active = true;
    const cue = () => {
      if (!active || savedTimelineAt.current >= 0 || !model?.selection?.clips.length) return;
      const clip = model.playback.clip;
      if (!clip || clip.videoPath !== videoPath) return;
      applyPlayback({
        ...model.playback,
        seekMs:
          item.initialTraceIndex === clip.traceIndex
            ? (model.markerSeekMs(videoPath ?? clip.videoPath, item.initialTraceIndex, 'start') ??
              clip.startMs)
            : clip.startMs,
      });
      if (resumePlayback.current) {
        resumePlayback.current = false;
        player.play();
      }
    };
    let sourceReady = false;
    setPlaybackError(null);
    const syncReady = () => {
      if (!active) return;
      if (player.status === 'error') {
        setPlaybackError('Unable to play video artifact.');
        return;
      }
      if (player.status !== 'readyToPlay') return;
      setPlaybackError(null);
      setDurationMs(player.duration * 1000);
      // Buffering can return to ready without restarting the selected clip.
      if (sourceReady) return;
      sourceReady = true;
      cue();
    };
    syncReady();
    const ready = player.addListener('sourceLoad', (event) => {
      const loadedDurationMs = videoSourceLoadDurationMs(source.uri, event);
      if (active && loadedDurationMs !== null) {
        setPlaybackError(null);
        setDurationMs(loadedDurationMs);
        setLoadedSource((previous) =>
          previous?.player === player &&
          previous.uri === source.uri &&
          previous.durationMs === loadedDurationMs
            ? previous
            : { player, uri: source.uri, durationMs: loadedDurationMs },
        );
        syncReady();
      }
    });
    const status = player.addListener(
      'statusChange',
      ({ status: nextStatus, error: playerError }) => {
        if (!active) return;
        if (nextStatus === 'error') {
          setPlaybackError(playerError?.message || 'Unable to play video artifact.');
          return;
        }
        if (nextStatus === 'readyToPlay') setPlaybackError(null);
        syncReady();
      },
    );
    const ended = player.addListener('playToEnd', () => {
      if (!active || !model || !videoPath || savedTimelineAt.current >= 0) return;
      const effect = model.playbackAt(videoPath, player.currentTime * 1000, player.duration * 1000);
      if (effect.sourceChanged) resumePlayback.current = true;
      applyPlayback(effect);
    });
    const updates = player.addListener('timeUpdate', ({ currentTime }) => {
      // A saved seek owns playback while the source loads. Clip bounds can seek
      // during a ready event and put the player back into buffering.
      if (!active || !model || !videoPath || savedTimelineAt.current >= 0) return;
      applyPlayback(model.playbackAt(videoPath, currentTime * 1000, player.duration * 1000));
    });
    return () => {
      active = false;
      ready.remove();
      status.remove();
      ended.remove();
      updates.remove();
    };
  }, [applyPlayback, model, player, source.uri, uri, videoPath]);

  /** A criterion from the overlay: select it, cue its clip here and play from its moment. */
  const chooseClaim = useCallback(
    (claimId: string, startMs: number | null) => {
      const chosen = model ? evidenceClaimPlayback(model, claimId, videoPath, startMs) : undefined;
      if (!chosen) return;
      invalidateTimelineAnchor();
      setCriterionId(claimId);
      updateSelection((value) => value + 1);
      if (!chosen.effect) return;
      resumePlayback.current = true;
      applyPlayback(chosen.effect);
      player.play();
    },
    [applyPlayback, invalidateTimelineAnchor, model, player, videoPath],
  );

  const review = recordingAcceptanceReview(acceptance, item.evidenceKey);
  const timeline = model?.recordings.find((recording) => recording.videoPath === videoPath);
  const groups = model?.timelineGroups(videoPath, undefined, durationMs) ?? [];
  const steps = timeline ? (
    <ScrollView
      horizontal
      nestedScrollEnabled
      contentContainerStyle={{ gap: 8, alignItems: 'flex-start' }}
    >
      {groups.map((group) => {
        const expanded = openGroups[`${videoPath}:${group.id}`] ?? group.defaultOpen;
        return (
          <View key={group.id} style={styles.timelineGroup}>
            <View style={styles.groupRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={group.summary}
                style={[styles.navButton, group.failed > 0 && styles.failedMarker]}
                disabled={group.startMs === null}
                testID="evidence-timeline-group"
                onPress={() => {
                  if (!model) return;
                  const effect = model.selectTimelineGroup(videoPath, group.id, durationMs);
                  if (effect.seekMs === null) return;
                  invalidateTimelineAnchor();
                  resumePlayback.current = true;
                  applyPlayback(effect);
                  updateSelection((value) => value + 1);
                  player.play();
                }}
              >
                <Text style={styles.detailText}>{group.summary}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={expanded ? 'Hide steps' : 'Show steps'}
                accessibilityState={{ expanded }}
                hitSlop={8}
                style={styles.groupToggle}
                onPress={() =>
                  setOpenGroups((previous) => ({
                    ...previous,
                    [`${videoPath}:${group.id}`]: !expanded,
                  }))
                }
              >
                <Text style={styles.detailText}>{expanded ? '▴' : '▾'}</Text>
              </Pressable>
            </View>
            {expanded ? (
              <ScrollView
                nestedScrollEnabled
                style={{ maxHeight: height * 0.32 }}
                ref={(scroll) => {
                  if (scroll) groupScrolls.current.set(group.id, scroll);
                  else groupScrolls.current.delete(group.id);
                }}
              >
                {group.markers.map((marker) => {
                  const seek = model?.markerSeekMs(
                    videoPath,
                    marker.traceIndex,
                    'start',
                    durationMs,
                  );
                  return (
                    <View
                      key={marker.traceIndex}
                      onLayout={
                        marker.traceIndex === group.firstFailureTraceIndex
                          ? (event) => {
                              const scroll = groupScrolls.current.get(group.id);
                              if (scroll && !focusedFailures.current.has(group.id)) {
                                focusedFailures.current.add(group.id);
                                scroll.scrollTo({
                                  y: event.nativeEvent.layout.y,
                                  animated: false,
                                });
                              }
                            }
                          : undefined
                      }
                    >
                      <Pressable
                        style={[styles.navButton, !marker.ok && styles.failedMarker]}
                        disabled={seek === null || seek === undefined}
                        testID={`evidence-marker-${marker.traceIndex}`}
                        onPress={() => {
                          if (
                            !model?.selectOccurrence(marker.traceIndex, {
                              videoPath,
                              mediaDurationMs: durationMs,
                            })
                          )
                            return;
                          invalidateTimelineAnchor();
                          resumePlayback.current = true;
                          applyPlayback(model.cueClip(0));
                          updateSelection((value) => value + 1);
                          player.play();
                        }}
                      >
                        <Text style={styles.detailText}>
                          {seek == null ? 'Unrecorded' : formatEvidenceReviewVideoTime(seek / 1000)}{' '}
                          · {marker.intent ?? marker.nodeId}
                        </Text>
                      </Pressable>
                    </View>
                  );
                })}
              </ScrollView>
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  ) : null;

  return (
    <View style={[styles.media, { width, height }]}>
      <VideoView
        testID="companion-evidence-video"
        player={player}
        style={[styles.media, { width, height }]}
        nativeControls
        surfaceType={Platform.OS === 'android' ? 'textureView' : undefined}
        fullscreenOptions={{ enable: true }}
        allowsPictureInPicture={false}
        contentFit="contain"
      />
      <View style={styles.controls}>
        {playbackError || error ? (
          <Text testID="companion-evidence-video-error" style={styles.detailText}>
            {playbackError ?? error}
          </Text>
        ) : null}
        {/* With the criteria overlay its pill names the criterion; the header has its verdict. */}
        {model?.selection?.caption && !(model && videoPath && review) ? (
          <Text style={styles.detailText}>{model.selection.caption}</Text>
        ) : null}
        {model?.selection?.message ? (
          <Text style={styles.detailText}>{model.selection.message}</Text>
        ) : null}
        {model && recordingPath && recordingRevision ? (
          <RecordingTimeline
            model={model}
            path={recordingPath}
            durationMs={durationMs}
            maxHeight={height * 0.25}
            selectedPage={timelinePage}
            onPage={(page) => {
              setTimelinePage(page);
              if (page < 0) setTimelineAt(-1);
            }}
            onSeek={(ms) => {
              onViewSelectionChange(item.uri);
              setTimelineAt(Math.round(ms));
            }}
          />
        ) : null}
        {model && videoPath && review ? (
          <EvidenceAcOverlay
            model={model}
            videoPath={videoPath}
            durationMs={durationMs}
            review={review}
            maxListHeight={height * 0.28}
            onChoose={chooseClaim}
          >
            {steps}
          </EvidenceAcOverlay>
        ) : (
          steps
        )}
      </View>
    </View>
  );
}

interface TextSlideProps {
  uri: string;
  width: number;
  height: number;
  authHeaders?: ArtifactHttpHeaders;
  isActive: boolean;
}

type TextSlideContent = { body: string; totalBytes: number } | { error: string };

function TextSlide({ uri, width, height, authHeaders, isActive }: TextSlideProps) {
  const [content, setContent] = useState<TextSlideContent | null>(null);
  useEffect(() => {
    setContent(null);
  }, [authHeaders, uri]);
  // The viewer mounts every slide; only the one on screen downloads.
  const load = isActive && content === null;
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    gatewayFetch(uri, authHeaders, {
      signal: controller.signal,
      headers: { Range: TEXT_PREVIEW_RANGE },
    })
      .then(async (res) => {
        const totalBytes = textPreviewTotalBytes(res.status, res.headers.get('Content-Range'));
        setContent({ body: totalBytes ? await res.text() : '', totalBytes });
      })
      .catch((err: Error) => {
        // Abort is the expected cleanup when the slide leaves the screen mid-fetch.
        if (err.name === 'AbortError') return;
        setContent({ error: err.message });
      });
    return () => controller.abort();
  }, [authHeaders, load, uri]);
  const chunks = useMemo(
    () => (content && 'body' in content ? textPreviewChunks(content.body) : []),
    [content],
  );
  return (
    <FlatList
      style={[styles.textSlide, { width, height }]}
      contentContainerStyle={styles.textContent}
      data={chunks}
      keyExtractor={(_, index) => String(index)}
      ListHeaderComponent={
        content === null ? (
          <Text style={styles.textBody}>Loading…</Text>
        ) : 'error' in content ? (
          <Text style={styles.textError}>Failed to load: {content.error}</Text>
        ) : content.totalBytes > TEXT_PREVIEW_MAX_BYTES ? (
          <Text style={styles.textError}>
            Showing the first {TEXT_PREVIEW_MAX_BYTES.toLocaleString()} of{' '}
            {content.totalBytes.toLocaleString()} bytes.
          </Text>
        ) : undefined
      }
      renderItem={({ item }) => (
        // Blocks follow one another, so the newline that ends a block is not drawn twice.
        <Text selectable style={styles.textBody}>
          {item.endsWith('\n') ? item.slice(0, -1) : item}
        </Text>
      )}
    />
  );
}

const styles = StyleSheet.create({
  timelineGroup: { maxWidth: 340, gap: 6 },
  groupRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  groupToggle: { minWidth: 32, minHeight: 36, alignItems: 'center', justifyContent: 'center' },
  // Above the player's own control bar, and drawn and hit-tested above the native player view.
  controls: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: NATIVE_CONTROLS_CLEARANCE,
    gap: 6,
    zIndex: 10,
    elevation: 10,
  },
  failedMarker: { borderLeftWidth: 3, borderLeftColor: colors.statusFail },
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: '#000',
  },
  slide: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  media: {
    flexShrink: 0,
    backgroundColor: '#000',
  },
  captionBar: {
    position: 'absolute',
    left: 20,
    right: 108,
    top: 20,
    gap: 4,
  },
  captionText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '700',
  },
  detailText: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12,
    fontWeight: '600',
  },
  indexText: {
    ...tabularNums,
    color: 'rgba(255,255,255,0.72)',
    fontSize: 12,
    fontWeight: '700',
  },
  textSlide: {
    flexGrow: 0,
    backgroundColor: '#0b0b10',
  },
  textContent: {
    padding: 16,
  },
  textBody: {
    color: '#e6e6f0',
    fontSize: 12,
    fontFamily: fonts.mono,
  },
  textError: {
    color: '#ff6b6b',
    fontSize: 12,
  },
  bottomDock: {
    position: 'absolute',
    left: 20,
    right: 20,
    bottom: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  bottomDockCentered: {
    justifyContent: 'center',
  },
  // Opaque: the recording's own text must not read through the controls.
  navButton: {
    backgroundColor: '#2a2a33',
    borderColor: colors.borderStrong,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radii.pill,
  },
  navButtonDisabled: {
    opacity: 0.35,
  },
  navText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '700',
  },
  topActions: {
    position: 'absolute',
    top: 20,
    right: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  annotatePill: {
    backgroundColor: colors.accent,
    borderColor: colors.borderStrong,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md + 2,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
    elevation: 6,
  },
  annotatePillText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm + 1,
    fontWeight: '900',
    letterSpacing: 0.2,
  },
  closeButton: {
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderColor: colors.borderStrong,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: radii.pill,
  },
  closeText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
});
