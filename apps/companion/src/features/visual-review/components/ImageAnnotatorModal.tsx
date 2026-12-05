import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { GestureHandlerRootView, LegacyScrollView } from 'react-native-gesture-handler';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useArtifactImageSource } from '../../../hooks/useHeldContent';
import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import {
  countUndescribedAnnotations,
  describedUniversalAnnotations,
  isAnnotatorVoiceDictationAvailable,
  toUniversalCaptureView,
  type UniversalImageTarget,
} from '../../../lib/universal-visual-feedback';
import { VISUAL_REVIEW_PALETTE } from '../../../lib/visual-review';
import { useConnectionStore } from '../../../store/connection';
import { NativeVoiceDictationBar } from '../../native-conversation/components/NativeVoiceDictationBar';
import { useLocalVoiceDictation } from '../../native-conversation/use-local-voice-dictation';
import { visualReviewStyles } from '../styles/visual-review.styles';
import {
  buildUniversalAnnotatorResult,
  initialUniversalAnnotatorState,
  universalAnnotatorOverallNote,
  universalAnnotatorReducer,
  type UniversalAnnotatorResult,
  universalAnnotatorSelectedAnnotation,
} from '../universal-annotator-state';

import { AnnotationCanvas } from './AnnotationCanvas';
import { AnnotationInspector } from './AnnotationInspector';

export type ImageAnnotatorModalResult = UniversalAnnotatorResult;

export interface ImageAnnotatorModalProps {
  visible: boolean;
  target: UniversalImageTarget | null;
  primaryActionLabel?: string;
  onSubmit?: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  secondaryActionLabel?: string;
  onSecondaryAction?: (result: ImageAnnotatorModalResult) => Promise<void> | void;
  showCopyAction?: boolean;
  primaryActionDisabledReason?: string | null;
  onClose: () => void;
}

function extractHttpHeaders(value: unknown): ArtifactHttpHeaders | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const NOOP = () => undefined;

function AnnotatorVoiceDictationControl({
  sessionScope,
  draft,
  label,
  disabled,
  compact = false,
  onApplyDraft,
}: {
  sessionScope: string;
  draft: string;
  label: string;
  disabled: boolean;
  compact?: boolean;
  onApplyDraft: (nextDraft: string) => void;
}) {
  const voice = useLocalVoiceDictation({
    sessionScope,
    draft,
    editable: !disabled,
    composerVisible: true,
    canSendInput: false,
    hasUploadingAttachments: false,
    attachModalOpen: false,
    focused: true,
    onApplyDraft,
    onAutoSendDraft: NOOP,
  });

  return (
    <View style={compact ? modalStyles.voiceCompactWrap : modalStyles.voiceWrap}>
      <View style={modalStyles.voiceRow}>
        <Pressable
          testID="universal-annotator-voice-dictate"
          accessibilityRole="button"
          accessibilityLabel={
            voice.micButton.active ? 'Stop voice dictation' : `Dictate ${label} via gateway`
          }
          accessibilityState={{
            disabled: voice.micButton.disabled,
            selected: voice.micButton.active,
          }}
          disabled={voice.micButton.disabled}
          style={[
            compact ? modalStyles.voiceCompactButton : modalStyles.voiceButton,
            voice.micButton.active && modalStyles.voiceButtonActive,
            voice.micButton.disabled && visualReviewStyles.buttonDisabled,
          ]}
          onPress={voice.toggleDictation}
        >
          <Ionicons
            name={
              voice.micButton.active
                ? 'stop'
                : voice.micButton.busy
                  ? 'ellipsis-horizontal'
                  : 'mic-outline'
            }
            size={17}
            color={voice.micButton.active ? '#ffffff' : colors.accent}
          />
          {!compact ? (
            <Text
              style={[
                modalStyles.voiceButtonText,
                voice.micButton.active && modalStyles.voiceButtonTextActive,
              ]}
            >
              {voice.micButton.active
                ? 'Stop dictation'
                : voice.micButton.busy
                  ? 'Transcribing…'
                  : `Dictate ${label}`}
            </Text>
          ) : null}
        </Pressable>
      </View>
      {voice.showBar ? (
        <NativeVoiceDictationBar
          phase={voice.phase}
          statusMessage={voice.statusMessage}
          permissionBlocked={voice.permissionBlocked}
          downloadProgress={voice.downloadProgress}
          canDownloadInline={voice.canDownloadInline}
          elapsedMs={voice.elapsedMs}
          waveformBars={voice.waveformBars}
          canStopAndSend={false}
          onStopToDraft={voice.stopToDraft}
          onStopAndSend={NOOP}
          onCancel={voice.cancelDictation}
          onDownloadModel={voice.downloadVoiceModel}
          onDismiss={voice.dismissStatus}
        />
      ) : null}
    </View>
  );
}

/**
 * Full-screen edge-to-edge single-image visual annotator modal. Reuses `AnnotationCanvas`
 * and `AnnotationInspector` directly so any live capture, recipe frame, or attached image
 * gets pins, drag areas, 6-color markers, and structured agent feedback without duplicating
 * geometry math.
 */
export function ImageAnnotatorModal({
  visible,
  target,
  primaryActionLabel = 'Send to Agent',
  onSubmit,
  secondaryActionLabel,
  onSecondaryAction,
  showCopyAction = false,
  primaryActionDisabledReason,
  onClose,
}: ImageAnnotatorModalProps) {
  const [state, dispatch] = useReducer(
    universalAnnotatorReducer,
    undefined,
    initialUniversalAnnotatorState,
  );
  // Fit mode fills the entire measured stage cleanly by default so the full portrait capture
  // is immediately reachable in both Pin and Area modes; Full toggles zoomed full-width scroll.
  const [fullWidth, setFullWidth] = useState(false);
  const [stageHeight, setStageHeight] = useState(0);
  const [notesOpen, setNotesOpen] = useState(false);
  const [measuredDimensions, setMeasuredDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<'primary' | 'secondary' | null>(null);
  const busyRef = useRef(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const scrollRef = useRef<LegacyScrollView>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const connectionStatus = useConnectionStore((s) => s.status);
  const gatewayVoiceStt = useConnectionStore((s) => s.gatewayVoiceStt);
  const voiceDictationAvailable = isAnnotatorVoiceDictationAvailable({
    connected: connectionStatus === 'connected',
    gatewayVoiceStt,
  });

  const targetIdentity = target
    ? `${target.uri}|${target.artifactPath ?? ''}|${target.label ?? ''}`
    : '';

  useEffect(() => {
    if (!visible) return;
    dispatch({ type: 'reset' });
    setFullWidth(false);
    setNotesOpen(false);
    setMeasuredDimensions(
      target?.width && target?.height ? { width: target.width, height: target.height } : null,
    );
    busyRef.current = false;
    setBusyAction(null);
    setStatusMessage(null);
    setErrorMessage(null);
  }, [visible, targetIdentity, target?.width, target?.height]);

  const verifiedImage = useArtifactImageSource(target?.uri ?? '', target?.headers, {
    path: target?.artifactPath ?? target?.label ?? '',
    sha256: target?.sha256,
  });

  const resolvedImageSource = useMemo<{ uri: string; headers?: ArtifactHttpHeaders }>(() => {
    const raw = verifiedImage.source;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'uri' in raw) {
      const uri = typeof raw.uri === 'string' && raw.uri ? raw.uri : (target?.uri ?? '');
      const headers = 'headers' in raw ? extractHttpHeaders(raw.headers) : undefined;
      return headers ? { uri, headers } : { uri };
    }
    return target?.headers
      ? { uri: target.uri, headers: target.headers }
      : { uri: target?.uri ?? '' };
  }, [verifiedImage.source, target?.headers, target?.uri]);

  const effectiveTarget = useMemo<UniversalImageTarget | null>(() => {
    if (!target) return null;
    const width = target.width ?? measuredDimensions?.width;
    const height = target.height ?? measuredDimensions?.height;
    return {
      ...target,
      uri: resolvedImageSource.uri || target.uri,
      headers: resolvedImageSource.headers,
      ...(width && height ? { width, height } : {}),
    };
  }, [target, measuredDimensions, resolvedImageSource.uri, resolvedImageSource.headers]);

  const capture = useMemo(
    () => (effectiveTarget ? toUniversalCaptureView(effectiveTarget) : null),
    [effectiveTarget],
  );

  const overallNote = universalAnnotatorOverallNote(state);
  const selectedAnnotation = universalAnnotatorSelectedAnnotation(state);
  const describedCount = describedUniversalAnnotations(state.draft.annotations).length;
  const undescribedCount = countUndescribedAnnotations(state.draft.annotations);
  const totalAnnotations = state.draft.annotations.length;
  const activeSwatchColor =
    selectedAnnotation?.color ??
    state.activeColor ??
    VISUAL_REVIEW_PALETTE[totalAnnotations % VISUAL_REVIEW_PALETTE.length];
  const inspectorOverlayOpen = notesOpen;

  const buildResultOrWarn = useCallback((): ImageAnnotatorModalResult | null => {
    if (!effectiveTarget) return null;
    const result = buildUniversalAnnotatorResult(effectiveTarget, state);
    if (!result) {
      setErrorMessage(
        undescribedCount > 0
          ? 'Add a comment to your pin(s) or write an overall note before continuing.'
          : 'Tap the image to add an annotation or write an overall note first.',
      );
      return null;
    }
    setErrorMessage(null);
    return result;
  }, [effectiveTarget, state, undescribedCount]);

  const handlePrimary = useCallback(async () => {
    if (!onSubmit || busyRef.current || primaryActionDisabledReason) return;
    const result = buildResultOrWarn();
    if (!result) return;
    busyRef.current = true;
    setBusyAction('primary');
    setStatusMessage(null);
    try {
      await onSubmit(result);
    } catch (cause) {
      if (mountedRef.current) {
        setErrorMessage(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }, [onSubmit, primaryActionDisabledReason, buildResultOrWarn]);

  const handleSecondary = useCallback(async () => {
    if (!onSecondaryAction || busyRef.current) return;
    const result = buildResultOrWarn();
    if (!result) return;
    busyRef.current = true;
    setBusyAction('secondary');
    setStatusMessage(null);
    try {
      await onSecondaryAction(result);
    } catch (cause) {
      if (mountedRef.current) {
        setErrorMessage(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }, [onSecondaryAction, buildResultOrWarn]);

  const handleCopy = useCallback(async () => {
    const result = buildResultOrWarn();
    if (!result) return;
    try {
      await Clipboard.setStringAsync(result.markdown);
      if (mountedRef.current) {
        setStatusMessage('Copied structured visual feedback to clipboard.');
      }
    } catch (cause) {
      if (mountedRef.current) {
        setErrorMessage(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }, [buildResultOrWarn]);

  const handleRequestClose = useCallback(() => {
    if (busyAction) return;
    onClose();
  }, [busyAction, onClose]);

  if (!visible || !effectiveTarget || !capture) return null;

  const title = effectiveTarget.label?.trim() || capture.platform || 'Annotate image';
  const primaryDisabled = Boolean(busyAction || primaryActionDisabledReason);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={handleRequestClose}
    >
      <GestureHandlerRootView style={modalStyles.root}>
        <SafeAreaView style={modalStyles.root} testID="universal-image-annotator-modal">
          {/* Compact slim top toolbar */}
          <View style={modalStyles.topToolbar}>
            <View style={modalStyles.topRow}>
              <Pressable
                testID="universal-annotator-close"
                accessibilityRole="button"
                accessibilityLabel="Close visual annotator"
                disabled={Boolean(busyAction)}
                style={[
                  modalStyles.compactChip,
                  Boolean(busyAction) && visualReviewStyles.buttonDisabled,
                ]}
                onPress={handleRequestClose}
              >
                <Ionicons name="close" size={16} color={colors.textPrimary} />
                <Text style={modalStyles.compactChipText}>Close</Text>
              </Pressable>

              <Text style={modalStyles.headerTitle} numberOfLines={1}>
                {title}
              </Text>

              <Pressable
                testID="universal-annotator-notes-toggle"
                accessibilityRole="button"
                accessibilityLabel={`Toggle annotation notes (${totalAnnotations})`}
                accessibilityState={{ selected: inspectorOverlayOpen }}
                style={[
                  modalStyles.compactChip,
                  inspectorOverlayOpen && modalStyles.compactChipActive,
                ]}
                onPress={() => {
                  triggerSelectionHaptic();
                  setNotesOpen((open) => !open);
                }}
              >
                <Ionicons
                  name="list-outline"
                  size={14}
                  color={inspectorOverlayOpen ? colors.accent : colors.textSecondary}
                />
                <Text
                  style={[
                    modalStyles.compactChipText,
                    inspectorOverlayOpen && modalStyles.compactChipTextActive,
                  ]}
                >
                  Notes ({totalAnnotations})
                </Text>
              </Pressable>
            </View>

            <View style={modalStyles.toolsRow}>
              <View style={modalStyles.modeGroup}>
                {(['point', 'area'] as const).map((mode) => (
                  <Pressable
                    key={mode}
                    testID={`universal-annotator-mode-${mode}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: state.mode === mode }}
                    style={[
                      modalStyles.toolPill,
                      state.mode === mode && modalStyles.toolPillActive,
                    ]}
                    onPress={() => {
                      triggerSelectionHaptic();
                      dispatch({ type: 'set-mode', mode });
                    }}
                  >
                    <Ionicons
                      name={mode === 'point' ? 'locate-outline' : 'crop-outline'}
                      size={13}
                      color={state.mode === mode ? colors.accent : colors.textSecondary}
                    />
                    <Text
                      style={[
                        modalStyles.toolPillText,
                        state.mode === mode && modalStyles.toolPillTextActive,
                      ]}
                    >
                      {mode === 'point' ? 'Pin' : 'Area'}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <View style={modalStyles.colorDotsRow}>
                {VISUAL_REVIEW_PALETTE.map((color) => {
                  const selected = activeSwatchColor === color;
                  return (
                    <Pressable
                      key={color}
                      testID={`universal-annotator-color-${color.slice(1)}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Marker color ${color}`}
                      accessibilityState={{ selected }}
                      style={[
                        modalStyles.colorDot,
                        { backgroundColor: color },
                        selected && modalStyles.colorDotActive,
                      ]}
                      onPress={() => {
                        triggerSelectionHaptic();
                        dispatch({ type: 'set-color', color });
                      }}
                    />
                  );
                })}
              </View>

              <Pressable
                testID="universal-annotator-full-width"
                accessibilityRole="button"
                accessibilityLabel={fullWidth ? 'Fit image to screen' : 'Full width image'}
                accessibilityState={{ selected: fullWidth }}
                style={[modalStyles.toolPill, fullWidth && modalStyles.toolPillActive]}
                onPress={() => {
                  triggerSelectionHaptic();
                  setFullWidth((value) => !value);
                }}
              >
                <Text
                  style={[modalStyles.toolPillText, fullWidth && modalStyles.toolPillTextActive]}
                >
                  {fullWidth ? 'Full' : 'Fit'}
                </Text>
              </Pressable>
            </View>
          </View>

          <KeyboardAvoidingView
            style={modalStyles.root}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            {/* Edge-to-edge full-screen image stage */}
            <View
              style={modalStyles.stageArea}
              onLayout={(event) => {
                const nextHeight = Math.floor(event.nativeEvent.layout.height);
                if (nextHeight > 0) setStageHeight(nextHeight);
              }}
            >
              <LegacyScrollView
                ref={scrollRef}
                style={modalStyles.stageScroll}
                contentContainerStyle={
                  fullWidth ? modalStyles.stageScrollFullWidth : modalStyles.stageScrollFit
                }
                keyboardShouldPersistTaps="handled"
              >
                {verifiedImage.read === 'mismatch' ? (
                  <View style={modalStyles.stageStatusBox}>
                    <Text style={visualReviewStyles.error} testID="universal-annotator-image-error">
                      Image digest verification failed for {capture.artifactPath}.
                    </Text>
                  </View>
                ) : verifiedImage.read === 'unavailable' ? (
                  <View style={modalStyles.stageStatusBox}>
                    <Text style={visualReviewStyles.error} testID="universal-annotator-image-error">
                      {capture.artifactPath} is unavailable offline.
                    </Text>
                  </View>
                ) : verifiedImage.read === 'reading' ? (
                  <View style={modalStyles.stageStatusBox}>
                    <Text
                      style={visualReviewStyles.muted}
                      testID="universal-annotator-image-loading"
                    >
                      Verifying image…
                    </Text>
                  </View>
                ) : (
                  <AnnotationCanvas
                    key={capture.image.uri}
                    capture={capture}
                    annotations={state.draft.annotations}
                    selectedAnnotationId={state.selectedAnnotationId}
                    mode={state.mode}
                    fullWidth={fullWidth}
                    availableHeight={stageHeight > 0 ? stageHeight - spacing.sm : undefined}
                    scrollRef={scrollRef}
                    onAdd={(input) => {
                      if (busyRef.current) return;
                      setErrorMessage(null);
                      dispatch({ type: 'add-annotation', input });
                    }}
                    onSelect={(annotationId) => {
                      if (busyRef.current) return;
                      dispatch({ type: 'select-annotation', annotationId });
                    }}
                    onMove={(annotationId, delta) => {
                      if (busyRef.current) return;
                      dispatch({ type: 'move-annotation', annotationId, delta });
                    }}
                    onImageDimensions={setMeasuredDimensions}
                  />
                )}
              </LegacyScrollView>

              {/* Floating expandable pin inspector overlay so image remains visible */}
              <View
                pointerEvents={inspectorOverlayOpen ? 'auto' : 'none'}
                style={
                  inspectorOverlayOpen
                    ? modalStyles.inspectorOverlay
                    : modalStyles.inspectorCollapsed
                }
              >
                {inspectorOverlayOpen ? (
                  <View style={modalStyles.inspectorHeader}>
                    <Text style={modalStyles.inspectorHeaderTitle}>
                      Pins &amp; Comments ({totalAnnotations})
                    </Text>
                    <Pressable
                      testID="universal-annotator-notes-hide"
                      accessibilityRole="button"
                      accessibilityLabel="Hide notes panel"
                      style={modalStyles.inspectorHideBtn}
                      onPress={() => {
                        setNotesOpen(false);
                        dispatch({ type: 'select-annotation', annotationId: null });
                      }}
                    >
                      <Text style={modalStyles.inspectorHideText}>Hide</Text>
                    </Pressable>
                  </View>
                ) : null}
                <LegacyScrollView
                  keyboardShouldPersistTaps="handled"
                  nestedScrollEnabled
                  contentContainerStyle={modalStyles.inspectorScrollContent}
                >
                  <AnnotationInspector
                    annotations={state.draft.annotations}
                    selectedAnnotationId={state.selectedAnnotationId}
                    editable={!busyAction}
                    onSelect={(annotationId) => {
                      if (busyRef.current) return;
                      dispatch({ type: 'select-annotation', annotationId });
                    }}
                    onUpdate={(annotationId, patch) => {
                      if (busyRef.current) return;
                      setErrorMessage(null);
                      dispatch({ type: 'update-annotation', annotationId, patch });
                    }}
                    onMove={(annotationId, delta) => {
                      if (busyRef.current) return;
                      dispatch({ type: 'move-annotation', annotationId, delta });
                    }}
                    onRemove={(annotationId) => {
                      if (busyRef.current) return;
                      dispatch({ type: 'remove-annotation', annotationId });
                    }}
                    noteAccessory={
                      voiceDictationAvailable && selectedAnnotation ? (
                        <AnnotatorVoiceDictationControl
                          sessionScope={`universal-annotator:${targetIdentity}:${selectedAnnotation.id}`}
                          draft={selectedAnnotation.body}
                          label="comment"
                          disabled={Boolean(busyAction)}
                          onApplyDraft={(nextDraft) => {
                            if (busyRef.current) return;
                            setErrorMessage(null);
                            dispatch({
                              type: 'update-annotation',
                              annotationId: selectedAnnotation.id,
                              patch: { body: nextDraft },
                            });
                          }}
                        />
                      ) : null
                    }
                  />
                </LegacyScrollView>
              </View>
            </View>

            {/* Pinned compact bottom steer bar */}
            <View style={modalStyles.bottomBar} testID="universal-annotator-actions">
              <View style={modalStyles.metaLineRow}>
                <Text style={modalStyles.summaryText} testID="universal-annotator-summary">
                  {describedCount} commented annotation{describedCount === 1 ? '' : 's'}
                  {undescribedCount > 0 ? ` · ${undescribedCount} without comment` : ''}
                  {overallNote.trim() ? ' · overall note added' : ''}
                </Text>
              </View>
              {primaryActionDisabledReason ? (
                <Text
                  style={modalStyles.disabledReasonText}
                  testID="universal-annotator-disabled-reason"
                >
                  {primaryActionDisabledReason}
                </Text>
              ) : null}
              {errorMessage ? (
                <Text style={modalStyles.errorText} testID="universal-annotator-error">
                  {errorMessage}
                </Text>
              ) : null}
              {statusMessage ? (
                <Text style={modalStyles.statusText} testID="universal-annotator-status">
                  {statusMessage}
                </Text>
              ) : null}

              {selectedAnnotation && !notesOpen ? (
                <View style={modalStyles.inlinePinRow} testID="universal-annotator-inline-pin-bar">
                  <View
                    style={[
                      modalStyles.inlinePinDot,
                      { backgroundColor: selectedAnnotation.color ?? colors.accent },
                    ]}
                  />
                  <TextInput
                    testID="universal-annotator-inline-pin-input"
                    style={modalStyles.inlinePinInput}
                    editable={!busyAction}
                    returnKeyType="done"
                    placeholder={`Comment on ${selectedAnnotation.shape === 'area' ? 'area' : 'pin'} #${
                      state.draft.annotations.findIndex((a) => a.id === selectedAnnotation.id) + 1
                    }…`}
                    placeholderTextColor={colors.textMuted}
                    value={selectedAnnotation.body}
                    onChangeText={(body) => {
                      if (busyRef.current) return;
                      setErrorMessage(null);
                      dispatch({
                        type: 'update-annotation',
                        annotationId: selectedAnnotation.id,
                        patch: { body },
                      });
                    }}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Done editing pin comment"
                    style={modalStyles.inlinePinDone}
                    onPress={() => dispatch({ type: 'select-annotation', annotationId: null })}
                  >
                    <Text style={modalStyles.inlinePinDoneText}>Done</Text>
                  </Pressable>
                </View>
              ) : null}

              <View style={modalStyles.steerInputRow}>
                <TextInput
                  testID="universal-annotator-overall-note"
                  style={modalStyles.steerInput}
                  editable={!busyAction}
                  multiline
                  returnKeyType="done"
                  submitBehavior="blurAndSubmit"
                  placeholder="Tell the agent what to fix on this screen…"
                  placeholderTextColor={colors.textMuted}
                  value={overallNote}
                  onChangeText={(body) => {
                    if (busyRef.current) return;
                    setErrorMessage(null);
                    dispatch({ type: 'set-overall-note', body });
                  }}
                />
                {voiceDictationAvailable && !selectedAnnotation ? (
                  <AnnotatorVoiceDictationControl
                    sessionScope={`universal-annotator:${targetIdentity}:overall`}
                    draft={overallNote}
                    label="overall note"
                    disabled={Boolean(busyAction)}
                    compact
                    onApplyDraft={(nextDraft) => {
                      if (busyRef.current) return;
                      setErrorMessage(null);
                      dispatch({ type: 'set-overall-note', body: nextDraft });
                    }}
                  />
                ) : null}
              </View>

              <View style={modalStyles.actionsRow}>
                {onSubmit ? (
                  <Pressable
                    testID="universal-annotator-submit"
                    accessibilityRole="button"
                    disabled={primaryDisabled}
                    style={[
                      modalStyles.primaryButton,
                      primaryDisabled && visualReviewStyles.buttonDisabled,
                    ]}
                    onPress={() => void handlePrimary()}
                  >
                    <Text style={modalStyles.primaryButtonText}>
                      {busyAction === 'primary' ? 'Sending…' : primaryActionLabel}
                    </Text>
                  </Pressable>
                ) : null}
                {onSecondaryAction && secondaryActionLabel ? (
                  <Pressable
                    testID="universal-annotator-secondary"
                    accessibilityRole="button"
                    disabled={Boolean(busyAction)}
                    style={[
                      modalStyles.secondaryButton,
                      Boolean(busyAction) && visualReviewStyles.buttonDisabled,
                    ]}
                    onPress={() => void handleSecondary()}
                  >
                    <Text style={modalStyles.secondaryButtonText}>
                      {busyAction === 'secondary' ? 'Opening…' : secondaryActionLabel}
                    </Text>
                  </Pressable>
                ) : null}
                {showCopyAction ? (
                  <Pressable
                    testID="universal-annotator-copy"
                    accessibilityRole="button"
                    disabled={Boolean(busyAction)}
                    style={[
                      modalStyles.secondaryButton,
                      Boolean(busyAction) && visualReviewStyles.buttonDisabled,
                    ]}
                    onPress={() => void handleCopy()}
                  >
                    <Text style={modalStyles.secondaryButtonText}>Copy</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </GestureHandlerRootView>
    </Modal>
  );
}

const modalStyles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bgBase,
  },
  topToolbar: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs + 2,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.xs + 2,
  },
  topRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  headerTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textAlign: 'center',
  },
  compactChip: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 30,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  compactChipActive: {
    backgroundColor: colors.accent + '20',
    borderColor: colors.accent,
  },
  compactChipText: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  compactChipTextActive: {
    color: colors.accent,
  },
  toolsRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  modeGroup: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  toolPill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: spacing.sm + 3,
    paddingVertical: 3,
  },
  toolPillActive: {
    backgroundColor: colors.accent + '20',
    borderColor: colors.accent,
  },
  toolPillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  toolPillTextActive: {
    color: colors.accent,
  },
  colorDotsRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 3,
  },
  colorDot: {
    borderColor: 'transparent',
    borderRadius: 10,
    borderWidth: 2,
    height: 18,
    width: 18,
  },
  colorDotActive: {
    borderColor: '#ffffff',
    transform: [{ scale: 1.15 }],
  },
  stageArea: {
    flex: 1,
    position: 'relative',
  },
  stageScroll: {
    backgroundColor: colors.bgBase,
    flex: 1,
  },
  stageScrollFullWidth: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingBottom: spacing.xl,
  },
  stageScrollFit: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  stageStatusBox: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  inspectorOverlay: {
    backgroundColor: colors.bgSurface + 'F5',
    borderColor: colors.borderStrong,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    borderTopWidth: 1,
    bottom: 0,
    left: 0,
    maxHeight: '52%',
    position: 'absolute',
    right: 0,
    zIndex: 12,
  },
  inspectorCollapsed: {
    height: 0,
    opacity: 0,
    overflow: 'hidden',
  },
  inspectorHeader: {
    alignItems: 'center',
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  inspectorHeaderTitle: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  inspectorHideBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  inspectorHideText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  inspectorScrollContent: {
    padding: spacing.md,
  },
  bottomBar: {
    backgroundColor: colors.bgSurface,
    borderTopColor: colors.borderStrong,
    borderTopWidth: 1,
    gap: spacing.xs + 2,
    paddingBottom: spacing.sm + 2,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
  },
  metaLineRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  summaryText: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  disabledReasonText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    lineHeight: 15,
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  statusText: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  steerInputRow: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  inlinePinRow: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  inlinePinDot: {
    borderRadius: 6,
    height: 10,
    width: 10,
  },
  inlinePinInput: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    minHeight: 28,
    paddingVertical: 0,
  },
  inlinePinDone: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 2,
  },
  inlinePinDoneText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  steerInput: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    maxHeight: 84,
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 1,
    textAlignVertical: 'top',
  },
  actionsRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flex: 1,
    justifyContent: 'center',
    minHeight: 40,
    paddingHorizontal: spacing.lg,
  },
  primaryButtonText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  secondaryButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 40,
    paddingHorizontal: spacing.md,
  },
  secondaryButtonText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  voiceWrap: {
    gap: spacing.xs,
  },
  voiceCompactWrap: {
    gap: spacing.xs,
  },
  voiceRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  voiceButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    minHeight: 36,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accent + '66',
    backgroundColor: colors.bgSurface,
  },
  voiceCompactButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  voiceButtonActive: {
    borderColor: colors.statusFail,
    backgroundColor: colors.statusFail,
  },
  voiceButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  voiceButtonTextActive: {
    color: '#ffffff',
  },
});
