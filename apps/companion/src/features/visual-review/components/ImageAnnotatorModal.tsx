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
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import {
  countUndescribedAnnotations,
  describedUniversalAnnotations,
  isAnnotatorVoiceDictationAvailable,
  toUniversalCaptureView,
  type UniversalImageTarget,
} from '../../../lib/universal-visual-feedback';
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
  onApplyDraft,
}: {
  sessionScope: string;
  draft: string;
  label: string;
  disabled: boolean;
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
    <View style={modalStyles.voiceWrap}>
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
            modalStyles.voiceButton,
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
            size={16}
            color={voice.micButton.active ? '#ffffff' : colors.accent}
          />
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
 * Reusable single-image visual annotator modal. Reuses `AnnotationCanvas` and
 * `AnnotationInspector` directly so any screenshot or attached image gets pins,
 * drag areas, 6-color markers, and structured agent feedback without duplicating
 * geometry math.
 */
export function ImageAnnotatorModal({
  visible,
  target,
  primaryActionLabel = 'Add to draft',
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
  const [fullWidth, setFullWidth] = useState(false);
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
          <View style={modalStyles.header}>
            <View style={modalStyles.headerText}>
              <Text style={visualReviewStyles.eyebrow}>Visual annotator</Text>
              <Text style={modalStyles.headerTitle} numberOfLines={1}>
                {title}
              </Text>
            </View>
            <Pressable
              testID="universal-annotator-close"
              accessibilityRole="button"
              accessibilityLabel="Close visual annotator"
              disabled={Boolean(busyAction)}
              style={[
                visualReviewStyles.chip,
                Boolean(busyAction) && visualReviewStyles.buttonDisabled,
              ]}
              onPress={handleRequestClose}
            >
              <Text style={visualReviewStyles.chipText}>Cancel</Text>
            </Pressable>
          </View>

          <KeyboardAvoidingView
            style={modalStyles.root}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <LegacyScrollView
              ref={scrollRef}
              style={visualReviewStyles.screen}
              contentContainerStyle={modalStyles.scrollContent}
              keyboardShouldPersistTaps="handled"
            >
              <View style={visualReviewStyles.row}>
                {(['point', 'area'] as const).map((mode) => (
                  <Pressable
                    key={mode}
                    testID={`universal-annotator-mode-${mode}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: state.mode === mode }}
                    style={[
                      visualReviewStyles.chip,
                      state.mode === mode && visualReviewStyles.chipActive,
                    ]}
                    onPress={() => dispatch({ type: 'set-mode', mode })}
                  >
                    <Text style={visualReviewStyles.chipText}>
                      {mode === 'point' ? 'Tap a point' : 'Drag an area'}
                    </Text>
                  </Pressable>
                ))}
                <Pressable
                  testID="universal-annotator-full-width"
                  accessibilityRole="button"
                  accessibilityState={{ selected: fullWidth }}
                  style={[visualReviewStyles.chip, fullWidth && visualReviewStyles.chipActive]}
                  onPress={() => setFullWidth((value) => !value)}
                >
                  <Text style={visualReviewStyles.chipText}>Full width</Text>
                </Pressable>
              </View>

              {verifiedImage.read === 'mismatch' ? (
                <Text style={visualReviewStyles.error} testID="universal-annotator-image-error">
                  Image digest verification failed for {capture.artifactPath}.
                </Text>
              ) : verifiedImage.read === 'unavailable' ? (
                <Text style={visualReviewStyles.error} testID="universal-annotator-image-error">
                  {capture.artifactPath} is unavailable offline.
                </Text>
              ) : verifiedImage.read === 'reading' ? (
                <Text style={visualReviewStyles.muted} testID="universal-annotator-image-loading">
                  Verifying image…
                </Text>
              ) : (
                <AnnotationCanvas
                  key={capture.image.uri}
                  capture={capture}
                  annotations={state.draft.annotations}
                  selectedAnnotationId={state.selectedAnnotationId}
                  mode={state.mode}
                  fullWidth={fullWidth}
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

              <View style={visualReviewStyles.card}>
                <Text style={visualReviewStyles.eyebrow}>Overall design note (optional)</Text>
                <TextInput
                  testID="universal-annotator-overall-note"
                  style={visualReviewStyles.input}
                  editable={!busyAction}
                  multiline
                  returnKeyType="done"
                  submitBehavior="blurAndSubmit"
                  placeholder="Feedback that applies to the whole screenshot…"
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
                    onApplyDraft={(nextDraft) => {
                      if (busyRef.current) return;
                      setErrorMessage(null);
                      dispatch({ type: 'set-overall-note', body: nextDraft });
                    }}
                  />
                ) : null}
              </View>

              <View style={visualReviewStyles.card} testID="universal-annotator-actions">
                <Text style={visualReviewStyles.muted} testID="universal-annotator-summary">
                  {describedCount} commented annotation{describedCount === 1 ? '' : 's'}
                  {undescribedCount > 0 ? ` · ${undescribedCount} without comment` : ''}
                  {overallNote.trim() ? ' · overall note added' : ''}
                </Text>
                {primaryActionDisabledReason ? (
                  <Text
                    style={visualReviewStyles.muted}
                    testID="universal-annotator-disabled-reason"
                  >
                    {primaryActionDisabledReason}
                  </Text>
                ) : null}
                {errorMessage ? (
                  <Text style={visualReviewStyles.error} testID="universal-annotator-error">
                    {errorMessage}
                  </Text>
                ) : null}
                {statusMessage ? (
                  <Text style={modalStyles.statusText} testID="universal-annotator-status">
                    {statusMessage}
                  </Text>
                ) : null}
                <View style={visualReviewStyles.row}>
                  {onSubmit ? (
                    <Pressable
                      testID="universal-annotator-submit"
                      accessibilityRole="button"
                      disabled={primaryDisabled}
                      style={[
                        visualReviewStyles.button,
                        primaryDisabled && visualReviewStyles.buttonDisabled,
                      ]}
                      onPress={() => void handlePrimary()}
                    >
                      <Text style={visualReviewStyles.buttonText}>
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
                        visualReviewStyles.button,
                        visualReviewStyles.buttonSecondary,
                        Boolean(busyAction) && visualReviewStyles.buttonDisabled,
                      ]}
                      onPress={() => void handleSecondary()}
                    >
                      <Text style={visualReviewStyles.buttonText}>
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
                        visualReviewStyles.button,
                        visualReviewStyles.buttonSecondary,
                        Boolean(busyAction) && visualReviewStyles.buttonDisabled,
                      ]}
                      onPress={() => void handleCopy()}
                    >
                      <Text style={visualReviewStyles.buttonText}>Copy</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            </LegacyScrollView>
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  scrollContent: {
    padding: spacing.xl,
    gap: spacing.lg,
    paddingBottom: spacing.xxxl * 2,
  },
  voiceWrap: {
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
  statusText: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
  },
});
